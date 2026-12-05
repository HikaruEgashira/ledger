import {expect, test} from "bun:test";
import {DAY, HOUR, issueBuckets, issueTransitions} from "@hikae/ledger-core/issueMetrics";
test("a reopened Issue retains its original first-close duration", () => {
  const issue = issueTransitions("issue", 0, [
    {id:"closed",at:50*DAY,state:"CLOSED"},
    {id:"again",at:50*DAY+HOUR,state:"OPEN"},
    {id:"final",at:51*DAY,state:"CLOSED"},
  ]);
  const days = issueBuckets([issue],50*DAY,52*DAY,DAY);
  expect(days[0]).toMatchObject({reopened:1,closed:1,firstHours:{p90:50*24}});
  expect(days[1]).toMatchObject({reopened:0,closed:1,firstHours:{p90:null}});
});
