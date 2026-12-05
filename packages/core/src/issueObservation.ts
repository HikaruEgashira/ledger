import {issueTransitions, type Issue, type IssueEvent} from './issueMetrics.js';

const page = 'pageInfo { hasNextPage endCursor }';
const timeline = (size:number) => `timelineItems(first:${size}, after:$eventCursor, itemTypes:[CLOSED_EVENT,REOPENED_EVENT]){
  totalCount nodes { __typename ... on ClosedEvent { id createdAt stateReason } ... on ReopenedEvent { id createdAt } } ${page}}`;
const openQuery = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){
  issues(first:100,after:$after,states:[OPEN],orderBy:{field:CREATED_AT,direction:ASC}){
  nodes {id createdAt updatedAt} ${page}}}}`;
const changedQuery = `query($owner:String!,$name:String!,$after:String,$since:DateTime!){
  repository(owner:$owner,name:$name){issues(first:50,after:$after,filterBy:{since:$since},orderBy:{field:CREATED_AT,direction:ASC}){
  nodes {id state closedAt} ${page}}}}`;
// GitHub can truncate filtered timeline connections when identical page arguments are batched across issues,
// even returning totalCount:0 for a closed Issue. Give each connection its own page size and follow its cursor.
function historyBatch(ids:string[]) {
  const declarations = ids.map((_,i) => `$id${i}:ID!`);
  const fields = ids.map((_,i) => `issue${i}:node(id:$id${i}){... on Issue{id createdAt state ${timeline(50+i)}}}`);
  return {query:`query(${declarations.join(',')},$eventCursor:String){${fields.join(' ')}}`,
    variables:Object.fromEntries(ids.map((id,i) => ['id'+i,id]))};
}
const eventsQuery = `query($id:ID!,$eventCursor:String){node(id:$id){... on Issue{${timeline(100)}}}}`;

type Params = Record<string, string | string[] | null>;
type Page<T> = {nodes:T[], pageInfo:{hasNextPage:boolean, endCursor:string | null}};
async function* paginate<T>(read:(cursor:string | null)=>Promise<Page<T>>) {
  let cursor: string | null = null;
  do {
    const {nodes, pageInfo} = await read(cursor);
    if (!Array.isArray(nodes) || typeof pageInfo?.hasNextPage !== 'boolean') throw new Error('Incomplete GitHub page');
    yield* nodes;
    if (!pageInfo.hasNextPage) break;
    if (!pageInfo.endCursor || pageInfo.endCursor === cursor) throw new Error('Missing GitHub cursor');
    cursor = pageInfo.endCursor;
  } while (true);
}
type RawEvent = {id:string, createdAt:string, stateReason?:string | null, __typename:string};
type Changed = {id:string, createdAt:string, state:string, timelineItems:Page<RawEvent> & {totalCount:number}};

export async function collectRepo(fullName:string, token:string, start:number, request: (path:string, token:string, body:{query:string, variables:Params}) => Promise<any>) {
  const [owner, name, extra] = fullName.split('/');
  if (!owner || !name || extra !== undefined) throw new Error('Invalid repository name');
  const query = async (query:string, variables:Params) => {
    const result = await request('graphql', token, {query, variables});
    if (result.errors?.length || !result.data) throw new Error('Incomplete GitHub issue query');
    return result.data;
  };
  const issues = new Map<string, Issue>();
  // Unchanged open issues supply the historical backlog. Changed issues (open AND closed) get full lifetime events.
  for await (const item of paginate<{id:string,createdAt:string,updatedAt:string}>(async after =>
    (await query(openQuery,{owner,name,after})).repository.issues)) {
    if (Date.parse(item.updatedAt) < start) issues.set(item.id, issueTransitions(item.id, Date.parse(item.createdAt), []));
  }
  const changedIds = new Set<string>();
  for await (const item of paginate<{id:string,state:string,closedAt:string|null}>(async after => (await query(changedQuery,
    {owner,name,after,since:new Date(start).toISOString()})).repository.issues)) {
    if (item.state !== 'CLOSED' || Date.parse(item.closedAt ?? '') >= start || !item.closedAt) changedIds.add(item.id);
  }
  const ids = [...changedIds];
  for (let offset = 0; offset < ids.length; offset += 25) {
    const batch = ids.slice(offset, offset + 25);
    const history = historyBatch(batch);
    const nodes = await query(history.query, history.variables);
    for (const [index,id] of batch.entries()) {
      const item:Changed = nodes['issue'+index];
      if (item?.id !== id) throw new Error('Issue disappeared during observation');
      const events:IssueEvent[] = [];
      for await (const event of paginate<RawEvent>(async cursor => cursor
        ? (await query(eventsQuery,{id:item.id,eventCursor:cursor})).node.timelineItems : item.timelineItems)) {
        if (!['ClosedEvent','ReopenedEvent'].includes(event.__typename)) throw new Error('Unknown issue event');
        events.push({id:event.id, at:Date.parse(event.createdAt), reason:event.stateReason, state:event.__typename === 'ClosedEvent' ? 'CLOSED' : 'OPEN'});
      }
      const issue = issueTransitions(item.id, Date.parse(item.createdAt), events);
      if (new Set(events.map(e => e.id)).size !== item.timelineItems.totalCount ||
          item.state !== (issue.changes.at(-1)?.kind === 'closed' ? 'CLOSED' : 'OPEN'))
        throw new Error('Incomplete lifetime issue history');
      issues.set(item.id, issue);
    }
  }
  return issues;
}
