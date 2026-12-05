import {expect, test} from "bun:test";
import {issueDays} from "./dashboard-metrics.ts";
import type {Event} from "./security-escalations.ts";

test("Issue metrics count reopens and preserve the first closure latency across reporting windows", () => {
  const opened: Event = {event:"opened",url:"issue",at:"2026-10-01T00:00:00Z",title:"",trusted:true,severity:"other"};
  const closed: Event = {event:"closed",url:"issue",at:"2026-11-20T00:00:00Z",by:"actor",by_type:"User",reason:"completed"};
  const again: Event = {event:"reopened",by:"actor",url:"issue",at:"2026-11-20T01:00:00Z"};
  const now = Date.parse("2026-11-21T02:00:00Z");
  const days = issueDays([again,closed,opened,{...closed,at:"2026-11-21T00:00:00Z"}],now);
  expect(days).toHaveLength(30);
  expect(days.at(-2)).toMatchObject({incoming:1,closed:1,p90:50*24});
  expect(days.at(-1)).toMatchObject({incoming:0,closed:1,p90:null});
  expect(issueDays([],now)).toEqual([]);
});
