export interface DashboardGraph {
  id: string;
  scope: string;
  title: string;
  width: string;
}
export function graphLayout(scopes: string[], layout?: {id:string, width?:string, hidden?:boolean}[]): DashboardGraph[];
export function renderDashboard(options: {
  graphs: (DashboardGraph & {panel: HTMLElement})[];
  cards: readonly object[];
  loaded: boolean;
  data: unknown;
  failed: boolean;
  taskDate: HTMLSelectElement;
  taskUnit: HTMLSelectElement;
  tableArea: HTMLElement;
  status: HTMLElement;
  retry: HTMLElement;
}): void;

export function stageAt(card: object, at: Date): string | null;
export function ledgerMetrics(cards: readonly object[], periods: {start:Date,end:Date,label:string}[]): {open:number,stage:Record<string,number>}[];
export function mountDashboardNavigation(container: HTMLElement): void;

export function inspectChart(panel: HTMLElement, dates: string[], series: [string, string, (number|string|null)[]][],
  unit: string, left: number, right: number, positions?: number[]): void;

export function mountLedger(container: HTMLElement): void;
export function ledgerRequest(url: string, init?: RequestInit): Promise<Pick<Response, 'ok'|'status'|'headers'|'redirected'|'json'|'text'>>;
export function boardStatus(row: {status:string}): string;
export function ledgerPlan(row: {status:string}): {steps:{label:string, state:'pending'|'current'|'blocked'|'done'}[], progress:number};
export function progressPanel(row: {status:string}): HTMLElement[];
export function createLedgerBoard<Row extends {status:string}, Decision>(board: HTMLElement, options: {
  avatar: (name:string) => HTMLElement;
  openSide: (row:Row) => void;
  decisionForm: (decision:Decision) => HTMLElement;
  appendHeld?: (list:HTMLElement) => void;
  hasHeld?: () => boolean;
  issues?: boolean;
  selected?: (row:Row) => boolean;
  modal?: boolean;
}): { render(rows:(Row & {decisionCard?:Decision})[], search?:string):void; resetPages():void };
export function seriesChart(config: {
  doc?:Document; title:string; times:number[]; start:number; end:number; maximum:number;
  series:{color:string; values:(number|null)[]; titles?:string[]; average?:boolean; radius?:number}[];
  xTicks:number[]; xLabel:(value:number)=>string; yTicks?:number[]; yLabel?:(value:number)=>string;
  gap?:number; stepped?:boolean; height?:number;
}): SVGSVGElement;
export function decisionControls(question:{options:string[], option_labels?:Record<string,{label?:string,description?:string}>},
  state:{key:string, busy?:string|boolean, drafts:Map<string,string>, free?:boolean, submit:(choice:string,custom:boolean)=>void}):HTMLElement;
