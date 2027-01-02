import {expect, test} from 'bun:test';
import {boardStatus, ledgerPlan} from '../dashboard.js';

test('queue membership requires a waiting job and active decisions take priority', () => {
  const row = {status:'queued',queue:{state:'waiting'}};
  expect(boardStatus({status:'queued'})).toBe('queued');
  expect(boardStatus(row)).toBe('in_queue');
  const decision = {...row, decisionCard:{}};
  expect(boardStatus(decision)).toBe('human_required');
  expect(ledgerPlan(decision).steps[0].state).toBe('blocked');
  expect(boardStatus({...row, status:'delivery_abandoned', queue:{state:'running'}})).toBe('delivery_abandoned');
});

test('numbered tasks and pull requests have distinct milestones', () => {
  const task = {kind:'issue',pr_number:24,status:'verifying'};
  expect(ledgerPlan(task).progress).toBe(67);
  expect(ledgerPlan({...task, kind:'review',status:'approved'}).progress).toBe(40);
});
