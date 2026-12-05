import test from 'node:test';
import assert from 'node:assert/strict';
import {DAY,HOUR,issueTransitions,issueBuckets} from '../dist/issueMetrics.js';

test('age distribution uses open membership at the exclusive cutoff and original creation time', () => {
  for (const width of [DAY,HOUR]) {
    const events = [{at:width,id:'close',state:'CLOSED'},{at:2*width,id:'reopen',state:'OPEN'}];
    const issues = [issueTransitions('a',0,events),issueTransitions('b',0,events),issueTransitions('c',2*width,[])];
    const rows = issueBuckets(issues,0,3*width,width);
    const scale = n => Number((n*width/DAY).toFixed(4));
    assert.deepEqual(rows.map(r=>r.open),[2,0,3]);
    assert.deepEqual(rows[0].ageDays,{min:scale(1),q1:scale(1),median:scale(1),q3:scale(1),max:scale(1),p90:scale(1)});
    assert.ok(Object.values(rows[1].ageDays).every(value=>value===null));
    assert.deepEqual(rows[2].ageDays,{min:scale(1),q1:scale(2),median:scale(3),q3:scale(3),max:scale(3),p90:scale(3)});
    assert.ok(Object.values(issueBuckets(issues.slice(0,1),0,width,width)[0].ageDays).every(value=>value===scale(1)));
  }
});
