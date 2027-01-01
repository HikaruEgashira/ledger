import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as store from "../lib/store.ts";
import { reviewRequests } from "../../../packages/core/src/review-request.ts";
import { judge } from "../../../packages/core/src/pr.ts";
import { basename, dirname, join, resolve } from "node:path";
import { cachedViewer, CHUNK, needsMonitor, readCache, writeCache, type Cache, type Probe, type Viewer } from "./monitor-cache.ts";
import {
  applyLive,
  hasConfirmedApproval,
  decisionFor,
  requireCurrentEvidence,
  standingApproval,
  standingReviewMatches,
  bindLegacyReviews,
  matchingChangeRequest,
  runGh,
  WITHDRAWAL_STARTED,
  approvalBody,
  DEFAULT_LEDGER,
  deliveryPlanDigest,
  deriveDeliveryStatus,
  evaluate,
  lazyOnlyChange,
  pendingCiOnlyChange,
  unsupportedChangeRequest,
  type Event,
  failureMessage,
  findRow,
  ghCommitReview,
  ghDismissReview,
  ghReviews,
  ghView,
  ghWrite,
  isSha,
  loadArtifact,
  printJson,
  readLedger,
  handOffReview,
  repeatsChangeRequest,
  unreadReply,
  rejectedWriteStatus,
  requireReleaseWorkflow,
  resolveArtifactPath,
  STATUS_FOR_ACTION,
  syncable,
  syncRows,
  monitorWithOutage,
  type Outage,
  outageProbeDue,
  prefetchSync,
  validateArtifact,
  validateLive,
  writeLedger,
} from "./core.ts";
import {
  ExitCode,
  isErrno,
  compareStrings,
  type Obj,
  parseTime,
  sameValue,
  ReviewCtlError,
  sha256,
  timestamp,
  withLedgerLock,
  isBlank,
} from "../lib/util.ts";

export interface Args {
  ledger: string;
  [key: string]: any;
}

function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const isWorkspaceLedger = (ledger: string) => realOr(ledger) === realOr(DEFAULT_LEDGER);

function requireWorkspaceLedger(args: Args, message: string): void {
  if (args.execute && !isWorkspaceLedger(args.ledger)) throw new ReviewCtlError(message);
}

function readArtifactFile(raw: string): [string, string, Buffer, unknown] {
  const [path, rel] = resolveArtifactPath(raw);
  let payload: Buffer;
  let artifact: unknown;
  try {
    payload = readFileSync(path);
    artifact = JSON.parse(payload.toString("utf8"));
  } catch (e) {
    throw new ReviewCtlError(
      `cannot read evidence artifact: ${isErrno(e) ? (e as Error).message : (e as Error).message}`,
    );
  }
  return [path, rel, payload, artifact];
}

// Recorded evidence points at an immutable content-addressed copy, so later rewrites of the working file cannot invalidate it.
function freezeArtifact(path: string, rel: string, payload: Buffer): [string, string] {
  const digest = sha256(payload);
  const name = `${basename(rel, ".json")}.${digest.slice(0, 16)}.json`;
  const frozenRel = join(dirname(rel), "records", name);
  const frozen = join(dirname(path), "records", name);
  if (!existsSync(frozen)) {
    mkdirSync(dirname(frozen), { recursive: true });
    writeFileSync(frozen, payload, { mode: 0o444 });
  }
  return [frozen, frozenRel];
}

export const syncFailed = (events: Event[]) => events.some((e) => ["SYNC_FAILED", "SYNC_DEFERRED", "SYNC_UNAVAILABLE", "SYNC_ABORTED", "SYNC_HALTED"].includes(e.event));

export function commandValidate(args: Args): void {
  const rows = readLedger(args.ledger);
  printJson({ ledger: args.ledger, records: rows.length, valid: true });
}

export function commandList(args: Args): void {
  for (const row of readLedger(args.ledger))
    if (!args.status?.length || args.status.includes(row.status)) printJson(row);
}

export function changeRequestSuperseded(row: Obj): boolean {
  const cr = row.change_request || {};
  const head = row.live?.headRefOid;
  return (
    row.status === "changes_requested" &&
    cr.verification === "confirmed" &&
    !isBlank(head) &&
    !sameValue(cr.head_sha, head)
  );
}

export function commandNext(args: Args): void {
  const actionable = readLedger(args.ledger).filter(
    (r) => ["queued", "reviewing", "error"].includes(r.status) || changeRequestSuperseded(r),
  );
  const due = actionable.slice(
    0,
    Math.max(0, args.limit < 0 ? actionable.length + args.limit : args.limit),
  );
  if (actionable.length > due.length)
    process.stderr.write(
      `WARNING: ${actionable.length - due.length} actionable rows beyond --limit\n`,
    );
  if (args.summary) {
    for (const row of due)
      process.stdout.write(
        `${row.status}\t${row.url}\t${row.last_error || row.decision?.action || ""}\n`,
      );
    process.stdout.write(`TOTAL\t${actionable.length}\n`);
    return;
  }
  for (const row of due) printJson(row);
}

export function commandSync(args: Args): void {
  let rows: Obj[] = [];
  const apply = args.url ? null : prefetchSync(readLedger(args.ledger));
  const events = withLedgerLock(args.ledger, () => {
    rows = readLedger(args.ledger);
    const out = apply ? apply(rows) : syncRows(rows, args.url);
    writeLedger(args.ledger, rows);
    return out;
  });
  for (const event of events) printJson(event);
  printJson({ event: "SYNC_COMPLETE", records: rows.length });
}

// A worker may finish after sync invalidated the approval. Replaying its old bytes must not
// restore the verified digest, even temporarily while evaluate reads the new record.
function requireFreshApprovalRead(row: Obj, artifact: Obj, digest: string): void {
  const a = row.approval, live = row.live;
  if (a?.verification !== "post-approval-threads-and-live-state" ||
      a.head_sha !== live.headRefOid || a.base_sha !== live.baseRefOid || hasConfirmedApproval(row, live)) return;
  if (digest === a.verified_evidence_sha256 || (artifact.verdict === "approve" &&
      (artifact.review_threads.pr_updated_at !== live.updatedAt ||
        parseTime(artifact.review_threads.verified_at) < parseTime(live.updatedAt) ||
        parseTime(artifact.reviewed_at) < parseTime(live.updatedAt))))
    throw new ReviewCtlError("approval evidence was invalidated; reread current PR activity and threads");
}

export function commandRecord(args: Args): void {
  const [workPath, workRel, payload, artifact] = readArtifactFile(args.artifact);
  validateArtifact(artifact, args.url);
  const [path, rel] = freezeArtifact(workPath, workRel, payload);
  const decision = withLedgerLock(args.ledger, () => {
    const rows = readLedger(args.ledger);
    const row = findRow(rows, args.url);
    requireCurrentEvidence(row, artifact);
    const pendingApproval = row.approval?.verification === "pending";
    if (row.status === "approval_pending_verification" || pendingApproval) {
      const prior = { path: row.evidence_path, sha: row.evidence_sha256 };
      // The refresh reloads recorded evidence, so a replaced artifact must be in place first.
      row.evidence_path = rel;
      row.evidence_sha256 = sha256(payload);
      if (syncFailed(syncRows(rows, row.url))) {
        row.evidence_path = prior.path;
        row.evidence_sha256 = prior.sha;
        writeLedger(args.ledger, rows);
        throw new ReviewCtlError("live refresh failed; approval confirmation is blocked");
      }
    }
    const approval: Obj = row.approval || {};
    const live: Obj = row.live || {};
    if (live.state !== "OPEN" || live.isDraft || artifact.head_sha !== live.headRefOid || artifact.base_sha !== live.baseRefOid) {
      if (pendingApproval) writeLedger(args.ledger, rows);
      throw new ReviewCtlError("review requires an open non-draft PR with matching refs");
    }
    const refsMatch =
      sameValue(approval.base_sha, live.baseRefOid) && sameValue(approval.head_sha, live.headRefOid);
    const pendingConfirmation = refsMatch && approval.verification === "pending";
    const frozenPlan = approval.delivery_plan_sha256;
    if (refsMatch && !isBlank(frozenPlan) && deliveryPlanDigest(artifact.delivery) !== frozenPlan) {
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError("the approved delivery plan cannot be changed");
    }
    const digest = sha256(payload);
    requireFreshApprovalRead(row, artifact, digest);
    const verified = approval.verified_evidence_sha256;
    if (
      refsMatch &&
      approval.verification === "post-approval-threads-and-live-state" &&
      !isBlank(verified) &&
      row.evidence_sha256 === verified &&
      digest !== verified
    ) {
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError("verified approval evidence cannot be changed");
    }
    row.evidence_path = rel;
    row.evidence_sha256 = digest;
    let [action, reasons]: [string, string[]] = evaluate(row);
    if (action === "approve" && pendingConfirmation) {
      const approvedAt = parseTime(approval.approved_at);
      const threadsVerifiedAt = parseTime(artifact.review_threads.verified_at);
      const reviewedAt = parseTime(artifact.reviewed_at);
      const confirmation: string[] = [];
      if (!standingReviewMatches(approval, live)) confirmation.push("approval is not current on GitHub");
      if (threadsVerifiedAt < approvedAt)
        confirmation.push("review threads were not verified after approval");
      if (reviewedAt < approvedAt)
        confirmation.push("review evidence was not refreshed after approval");
      if (confirmation.length) {
        action = "approval_pending_verification";
        reasons = confirmation;
        row.status = "approval_pending_verification";
      } else {
        action = "approved";
        row.status = "approved";
        approval.verified_at = timestamp();
        approval.verification = "post-approval-threads-and-live-state";
        Object.assign(approval, { verified_evidence_sha256: digest, request_generation: row.request_generation ?? 0 });
        row.approval = approval;
        chmodSync(path, 0o444);
      }
    } else if (pendingConfirmation) {
      action = "approval_pending_verification";
      if (live.state === "MERGED" && row.status !== "completed")
        row.status = deriveDeliveryStatus(row.delivery?.receipts ?? []);
      else row.status = "approval_pending_verification";
    } else if (
      action === "approve" &&
      refsMatch &&
      approval.verification === "post-approval-threads-and-live-state" && standingReviewMatches(approval, live)
    ) {
      action = "approved";
      row.status = "approved";
      approval.verified_at = timestamp();
      Object.assign(approval, { verified_evidence_sha256: digest, request_generation: row.request_generation ?? 0 });
      row.approval = approval;
      chmodSync(path, 0o444);
    } else {
      const map: Obj = { ...STATUS_FOR_ACTION };
      delete map.wait;
      row.status = map[action] ?? row.status;
    }
    row.decision = decisionFor(row, action, reasons);
    writeLedger(args.ledger, rows);
    return row.decision;
  });
  // Name what was read: an older file left at this path looks the same as a fresh one.
  printJson({ ...decision, artifact: workPath, reviewed_at: (artifact as Obj).reviewed_at });
}

export function commandGate(args: Args): void {
  // A stored snapshot can predate a re-run that turned a check green; judge the live PR.
  const [row, action, reasons] = withLedgerLock(args.ledger, () => {
    const rows = readLedger(args.ledger);
    const row = findRow(rows, args.url);
    const failed = syncFailed(syncRows(rows, row.url));
    writeLedger(args.ledger, rows);
    if (failed) throw new ReviewCtlError("live refresh failed; gate is blocked");
    return [row, ...evaluate(row)] as const;
  });
  printJson({ action, reasons, url: row.url });
  if (action !== "approve") throw new ExitCode(2);
}

/** Called only after evaluate accepted the current evidence and all live gates. */
export function bindStandingApproval(row: Obj, gate: Obj, artifact: Obj, review: Obj): void {
  const live = row.live;
  const approval = {
    gate, base_sha: live.baseRefOid, head_sha: live.headRefOid,
    approved_at: review.submittedAt, review_id: review.id, standing_login: review.author.login.toLowerCase(),
    verification: "post-approval-threads-and-live-state", verified_at: timestamp(),
    verified_evidence_sha256: row.evidence_sha256, request_generation: row.request_generation ?? 0,
    delivery_plan: artifact.delivery, delivery_plan_sha256: deliveryPlanDigest(artifact.delivery),
  };
  if (!standingReviewMatches(approval, live) || !review.submittedAt ||
      parseTime(artifact.review_threads.verified_at) < parseTime(review.submittedAt) ||
      parseTime(artifact.reviewed_at) < parseTime(review.submittedAt))
    throw new ReviewCtlError("standing approval needs a current review ID and a fresh PR and thread read");
  requireCurrentEvidence(row, artifact);
  row.approval = approval;
  row.decision = decisionFor(row, "approved", []);
  row.status = "approved";
}

export function commandApprove(args: Args): void {
  requireWorkspaceLedger(args, "executed approvals require the workspace ledger");
  const done = withLedgerLock(args.ledger, () => {
    const rows = readLedger(args.ledger);
    const row = findRow(rows, args.url);
    const events = syncRows(rows, row.url);
    if (syncFailed(events)) {
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError("live refresh failed; approval is blocked");
    }
    const gate: Obj = {};
    const [action, reasons] = evaluate(row, { approvalGate: gate });
    if (action !== "approve") {
      writeLedger(args.ledger, rows);
      printJson({ action, reasons, url: row.url });
      throw new ExitCode(2);
    }
    // Before the dry-run answer and before any approval write. A confirmed approval posts nothing, so it is not rechecked.
    if (!hasConfirmedApproval(row, row.live)) {
      const evidence = loadArtifact(row);
      if (evidence === null) throw new Error("AssertionError");
      try {
        requireReleaseWorkflow(row, evidence.delivery);
      } catch (e) {
        if (e instanceof ReviewCtlError) writeLedger(args.ledger, rows);
        throw e;
      }
    }
    if (!args.execute) {
      writeLedger(args.ledger, rows);
      printJson({ action: "approve", execute: false, url: row.url });
      return null;
    }
    const approval: Obj = row.approval || {};
    const sameRefs =
      sameValue(approval.base_sha, row.live.baseRefOid) && sameValue(approval.head_sha, row.live.headRefOid);
    if (sameRefs && approval.verification === "write-outcome-unknown") {
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError(
        "a commit-bound approval write has an unknown outcome; reconcile that attempt before retrying",
      );
    }
    if (sameRefs && approval.verification === "pending") {
      writeLedger(args.ledger, rows);
      printJson({ action: "approval_pending_verification", url: row.url });
      throw new ExitCode(2);
    }
    if (hasConfirmedApproval(row, row.live)) {
      writeLedger(args.ledger, rows);
      printJson({ action: "already_approved", url: row.url });
      return null;
    }
    const baseSha: string = row.live.baseRefOid;
    const headSha: string = row.live.headRefOid;
    const artifact = loadArtifact(row);
    if (artifact === null) throw new Error("AssertionError");
    const existing = standingApproval(row);
    if (existing) {
      bindStandingApproval(row, gate, artifact, existing);
      writeLedger(args.ledger, rows);
      printJson({ action: "approved", review_id: existing.id, url: row.url });
      return null;
    }
    if (sameRefs && approval.verification === "post-approval-threads-and-live-state")
      throw new ReviewCtlError("prior approval is no longer current; reconcile the review before posting");
    const plan = artifact.delivery;
    const body = approvalBody(artifact, row.live);
    let result, response;
    try {
      [result, response] = ghCommitReview(row, headSha, "APPROVE", body);
    } catch (e) {
      if (!(e instanceof ReviewCtlError)) throw e;
      row.approval = {
        gate,
        base_sha: baseSha,
        head_sha: headSha,
        attempted_at: timestamp(),
        verification: "write-outcome-unknown",
        delivery_plan: plan,
        delivery_plan_sha256: deliveryPlanDigest(plan),
      };
      row.last_error = "commit-bound approval write outcome is unknown: " + e.message;
      row.status = "error";
      writeLedger(args.ledger, rows);
      throw e;
    }
    if (result.returncode) {
      const rejected = rejectedWriteStatus(result);
      const record: Obj = {
        gate,
        base_sha: baseSha,
        head_sha: headSha,
        attempted_at: timestamp(),
        delivery_plan: plan,
        delivery_plan_sha256: deliveryPlanDigest(plan),
      };
      const message = failureMessage(result, "GitHub review command failed");
      if (rejected !== null) {
        record.verification = "write-rejected";
        record.http_status = rejected;
        row.last_error = `commit-bound approval write was rejected (HTTP ${rejected}): ${message}`;
      } else {
        record.verification = "write-outcome-unknown";
        row.last_error = "commit-bound approval write outcome is unknown: " + message;
      }
      row.approval = record;
      row.status = "error";
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError(row.last_error);
    }
    if (response === null) throw new Error("AssertionError");
    const approvedAt = response.submitted_at || timestamp();
    parseTime(approvedAt);
    row.approval = {
      gate,
      base_sha: baseSha,
      head_sha: headSha,
      approved_at: approvedAt,
      review_id: response.id ?? null,
      review_node_id: response.node_id,
      standing_login: response.user?.login?.toLowerCase(),
      review_url: response.html_url ?? null,
      write_outcome: "confirmed",
      verification: "pending",
      delivery_plan: plan,
      delivery_plan_sha256: deliveryPlanDigest(plan),
    };
    let post: Obj;
    try {
      post = ghView(row.url);
    } catch (e) {
      if (!(e instanceof ReviewCtlError)) throw e;
      row.status = "error";
      row.evidence_path = null;
      row.evidence_sha256 = null;
      row.last_error = `post-approval verification failed: ${e.message}`;
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError(row.last_error);
    }
    if (post.baseRefOid !== baseSha || post.headRefOid !== headSha) {
      applyLive(row, post);
      row.approval.verification = "invalidated-ref-change";
      row.approval.observed_base_sha = post.baseRefOid;
      row.approval.observed_head_sha = post.headRefOid;
      let compensationError: string | null = null;
      if (post.state === "OPEN") {
        try {
          const [compensation] = ghCommitReview(
            row,
            post.headRefOid,
            "REQUEST_CHANGES",
            "The pull request changed during approval. The prior commit-bound approval does not cover this head; re-review is required.",
          );
          if (compensation.returncode)
            compensationError = failureMessage(compensation, "compensating review failed");
        } catch (e) {
          if (!(e instanceof ReviewCtlError)) throw e;
          compensationError = e.message;
        }
      }
      row.last_error = compensationError
        ? `PR changed during commit-bound approval; the new head remains unreviewed and compensating review failed: ${compensationError}`
        : "PR changed during commit-bound approval; the old-head approval was invalidated and the new head requires re-review";
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError(row.last_error);
    }
    applyLive(row, post);
    if (post.state === "OPEN" && !post.isDraft) row.status = "approval_pending_verification";
    row.last_error = null;
    writeLedger(args.ledger, rows);
    return { events, headSha, url: row.url };
  });
  if (!done) return;
  for (const event of done.events) printJson(event);
  printJson({ action: "approval_pending_verification", head_sha: done.headSha, url: done.url });
}

export function commandRequestChanges(args: Args): void {
  requireWorkspaceLedger(args, "executed reviews require the workspace ledger");
  const [bodyPath] = resolveArtifactPath(args.body_file);
  let body: Buffer;
  try {
    body = readFileSync(bodyPath);
  } catch (e) {
    throw new ReviewCtlError(`cannot read review body: ${(e as Error).message}`);
  }
  if (
    !body.toString("latin1").replace(/^[ \t\n\r\v\f]+|[ \t\n\r\v\f]+$/g, "") ||
    body.length > 65536
  )
    throw new ReviewCtlError("review body must contain 1..65536 bytes");
  let bodyText: string;
  try {
    bodyText = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    throw new ReviewCtlError("review body must be UTF-8");
  }
  const bodyDigest = sha256(body);

  const out = withLedgerLock(args.ledger, () => {
    const rows = readLedger(args.ledger);
    const row = findRow(rows, args.url);
    if (syncFailed(syncRows(rows, row.url))) {
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError("live refresh failed; request-changes is blocked");
    }
    const [evaluated, reasons] = evaluate(row);
    const action = evaluated === "changes_requested" && (lazyOnlyChange(row, reasons) || pendingCiOnlyChange(row, reasons)) ? "wait_ci" : evaluated;
    if (action !== "changes_requested" || unsupportedChangeRequest(row, reasons)) {
      writeLedger(args.ledger, rows);
      printJson({ action, reasons: action === "changes_requested" ? ["no live blocker or open blocking finding supports the change request"] : reasons, url: row.url });
      throw new ExitCode(2);
    }
    const headSha: string = row.live.headRefOid;
    const previous: Obj = row.change_request || {};
    const same =
      sameValue(previous.base_sha, row.live.baseRefOid) &&
      sameValue(previous.head_sha, headSha) &&
      sameValue(previous.body_sha256, bodyDigest);
    if (same && previous.write_outcome === "unknown") {
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError(
        "a commit-bound request-changes write has an unknown outcome; reconcile that attempt before retrying",
      );
    }
    if (same && previous.write_outcome === "confirmed" && previous.verification === "confirmed" && matchingChangeRequest(row.live, previous)) {
      if (args.execute && !unreadReply(row)) {
        previous.request_generation = row.request_generation ?? 0;
        delete row.handoff;
      }
      writeLedger(args.ledger, rows);
      printJson({ action: "already_requested", url: row.url });
      return null;
    }
    if (!args.execute) {
      writeLedger(args.ledger, rows);
      printJson({ action: "request_changes", execute: false, head_sha: headSha, url: row.url });
      return null;
    }
    if (unreadReply(row)) {
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError("the author replied after the threads were read; read the reply and record the evidence again");
    }
    if (repeatsChangeRequest(row, reasons)) {
      writeLedger(args.ledger, rows);
      handOffReview(row, "a second change request on this PR: decide whether the author's answer already settles it", () => writeLedger(args.ledger, rows));
    }
    const baseSha: string = row.live.baseRefOid;
    let result, response;
    try {
      [result, response] = ghCommitReview(row, headSha, "REQUEST_CHANGES", bodyText);
    } catch (e) {
      if (!(e instanceof ReviewCtlError)) throw e;
      row.status = "error";
      row.change_request = {
        request_generation: row.request_generation ?? 0,
        base_sha: baseSha,
        head_sha: headSha,
        body_sha256: bodyDigest,
        attempted_at: timestamp(),
        write_outcome: "unknown",
      };
      row.last_error = "commit-bound request-changes outcome is unknown: " + e.message;
      writeLedger(args.ledger, rows);
      throw e;
    }
    if (result.returncode) {
      const rejected = rejectedWriteStatus(result);
      // A rejected duplicate write (422) leaves the earlier identical request standing on GitHub: settle on it.
      let standing: Obj | null = null;
      let review: Obj | undefined;
      if (rejected === 422) {
        try {
          const viewer = runGh(["api", "user", "--jq", ".login"]);
          if (viewer === "timeout" || viewer.returncode) throw new ReviewCtlError("unknown reviewer");
          const post = ghView(row.url);
          if (
            post.baseRefOid === baseSha &&
            post.headRefOid === headSha &&
            post.state === "OPEN" && !post.isDraft
          ) {
            review = matchingChangeRequest(post, { head_sha: headSha, body_sha256: bodyDigest }, new Set([viewer.stdout.trim().toLowerCase()]));
            standing = post;
          }
        } catch (e) {
          if (!(e instanceof ReviewCtlError)) throw e;
        }
      }
      if (standing && review) {
        applyLive(row, standing);
        if (standing.state === "OPEN" && !standing.isDraft) row.status = "changes_requested";
        row.change_request = {
          request_generation: row.request_generation ?? 0,
          base_sha: baseSha,
          head_sha: headSha,
          body_sha256: bodyDigest,
          submitted_at: review.submitted_at,
          standing_login: review.login,
          review_node_id: review.id,
          write_outcome: "confirmed",
          verification: "confirmed",
        };
        row.last_error = null;
        writeLedger(args.ledger, rows);
        return { action: "changes_requested", head_sha: headSha, url: row.url };
      }
      row.status = "error";
      const changeRequest: Obj = {
        base_sha: baseSha,
        head_sha: headSha,
        body_sha256: bodyDigest,
        attempted_at: timestamp(),
      };
      const message = failureMessage(result, "GitHub review command failed");
      if (rejected !== null) {
        changeRequest.write_outcome = "rejected";
        changeRequest.http_status = rejected;
        row.last_error = `commit-bound request-changes write was rejected (HTTP ${rejected}): ${message}`;
      } else {
        changeRequest.write_outcome = "unknown";
        row.last_error = "commit-bound request-changes outcome is unknown: " + message;
      }
      row.change_request = changeRequest;
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError(row.last_error);
    }
    if (response === null) throw new Error("AssertionError");
    row.change_request = {
      request_generation: row.request_generation ?? 0,
      base_sha: baseSha,
      head_sha: headSha,
      body_sha256: bodyDigest,
      submitted_at: response.submitted_at,
      review_id: response.id ?? null,
      review_node_id: response.node_id,
      standing_login: response.user?.login?.toLowerCase(),
      review_url: response.html_url ?? null,
      write_outcome: "confirmed",
      verification: "pending-live-refresh",
    };
    let post: Obj;
    try {
      post = ghView(row.url);
    } catch (e) {
      if (!(e instanceof ReviewCtlError)) throw e;
      row.status = "error";
      row.last_error = "request-changes was submitted, but live verification failed: " + e.message;
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError(row.last_error);
    }
    if (post.baseRefOid !== baseSha || post.headRefOid !== headSha) {
      applyLive(row, post);
      row.change_request.verification = "stale-ref";
      row.change_request.observed_base_sha = post.baseRefOid;
      row.change_request.observed_head_sha = post.headRefOid;
      row.last_error =
        "PR refs changed while request-changes was submitted; re-review the current head";
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError(row.last_error);
    }
    applyLive(row, post);
    if (post.state === "OPEN" && !post.isDraft) row.status = "changes_requested";
    if (!matchingChangeRequest(post, row.change_request)) {
      row.status = "error";
      row.last_error = "submitted review is not the current matching change request";
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError(row.last_error);
    }
    row.change_request.verification = "confirmed";
    row.last_error = null;
    writeLedger(args.ledger, rows);
    return { action: "changes_requested", head_sha: headSha, url: row.url };
  });
  if (out) printJson(out);
}

/** The agent's relevance judgment: the only way a row leaves `candidate` (Lean Pr.judge); a queued row judged before this gate existed gets its record. */
export function commandJudge(args: Args): void {
  if (isBlank(args.reason)) throw new ReviewCtlError("--reason is required: why this PR is or is not mine to review");
  const relevant = args.verdict === "relevant";
  const out = withLedgerLock(args.ledger, () => {
    const rows = readLedger(args.ledger);
    const row = findRow(rows, args.url);
    if (row.status !== "candidate" && !(row.status === "queued" && row.relevance?.verdict !== "relevant"))
      throw new ReviewCtlError(`only a candidate or an unjudged queued row can be judged (status ${row.status})`);
    // A poller judge can have started before the user's request arrived.
    if (!relevant && reviewRequests(row).some((q) => q.source === "user" && q.active && q.strength === "required"))
      throw new ReviewCtlError("the user requested this exact URL; read the current review_requests before judging");
    const from = row.status;
    row.relevance = { verdict: relevant ? "relevant" : "dismissed", reason: String(args.reason).slice(0, 500), by: "agent", at: timestamp() };
    // Only a queued judge can be superseded by a later all-PR scope.
    // A manual dismissal has no judge scope, even when intake used the poller.
    if (!relevant) row.relevance.judge_scope = process.env.LEDGER_JOB === "1" && process.env.QUEUE_URL === row.url
      ? process.env.QUEUE_JUDGE_SCOPE ?? null : null;
    if (row.relevance.judge_scope) row.relevance.judge_all = process.env.QUEUE_JUDGE_ALL === "true";
    row.status = from === "candidate" ? judge(from, relevant) : relevant ? "queued" : "dismissed";
    writeLedger(args.ledger, rows);
    return { action: "judged", url: row.url, from, status: row.status };
  });
  printJson(out);
}

export function commandWithdraw(args: Args): void {
  requireWorkspaceLedger(args, "executed withdrawals require the workspace ledger");
  const reviewId: number = args.review_id;
  if (!Number.isInteger(reviewId) || reviewId < 1)
    throw new ReviewCtlError("review ID must be a positive integer");
  if (!isSha(args.base_sha) || !isSha(args.head_sha))
    throw new ReviewCtlError("expected base and head must be 40-character SHAs");
  const message = args.message.trim();
  if (!message || Buffer.byteLength(message) > 1024)
    throw new ReviewCtlError("withdrawal message must contain 1..1024 UTF-8 bytes");
  const messageDigest = sha256(message);

  const out = withLedgerLock(args.ledger, () => {
    const rows = readLedger(args.ledger);
    const row = findRow(rows, args.url);
    const events = syncRows(rows, row.url);
    if (syncFailed(events)) {
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError("live refresh failed; review withdrawal is blocked");
    }
    const live = row.live;
    if (live.state !== "OPEN" || live.isDraft || live.baseRefOid !== args.base_sha || live.headRefOid !== args.head_sha) {
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError("withdrawal requires the expected refs on an open non-draft PR");
    }
    const expectedReviewUrl = `${row.url}#pullrequestreview-${reviewId}`;
    const previous: Obj = row.withdrawal || {};
    const same =
      previous.base_sha === args.base_sha &&
      previous.head_sha === args.head_sha &&
      previous.review_id === reviewId;
    if (same && !sameValue(previous.message_sha256, messageDigest)) {
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError("withdrawal message changed for the same review and refs");
    }
    if (same && previous.write_outcome === "confirmed" && previous.verification === "confirmed") {
      writeLedger(args.ledger, rows);
      printJson({
        action: "already_withdrawn",
        base_sha: args.base_sha,
        head_sha: args.head_sha,
        review_id: reviewId,
        url: row.url,
      });
      return null;
    }
    if (previous.write_outcome === "unknown") {
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError(
        "the guarded review withdrawal has an unknown outcome; sync the exact review before retrying",
      );
    }
    const resume = same && previous.write_outcome === "confirmed";
    const changeRequest: Obj = row.change_request || {};
    if (
      changeRequest.base_sha !== args.base_sha ||
      changeRequest.head_sha !== args.head_sha ||
      changeRequest.review_id !== reviewId ||
      changeRequest.review_url !== expectedReviewUrl ||
      changeRequest.write_outcome !== "confirmed" ||
      changeRequest.verification !== "confirmed"
    ) {
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError("target is not the row's current confirmed change request");
    }
    if (!resume && live.reviewDecision !== "CHANGES_REQUESTED") {
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError("the current live PR decision is not CHANGES_REQUESTED");
    }
    if (!args.execute) {
      writeLedger(args.ledger, rows);
      printJson({
        action: resume ? "verify_withdrawal" : "withdraw",
        base_sha: args.base_sha,
        execute: false,
        head_sha: args.head_sha,
        message_sha256: messageDigest,
        review_id: reviewId,
        review_url: expectedReviewUrl,
        url: row.url,
      });
      return null;
    }
    let withdrawal: Obj;
    if (resume) withdrawal = previous;
    else {
      withdrawal = {
        base_sha: args.base_sha,
        head_sha: args.head_sha,
        review_id: reviewId,
        review_url: expectedReviewUrl,
        message_sha256: messageDigest,
        attempted_at: timestamp(),
        write_outcome: "unknown",
        verification: "write-outcome-unknown",
      };
      row.withdrawal = withdrawal;
      row.status = "error";
      row.last_error = WITHDRAWAL_STARTED;
      writeLedger(args.ledger, rows);
      let result, response;
      try {
        [result, response] = ghDismissReview(row, reviewId, args.head_sha, message);
      } catch (e) {
        if (!(e instanceof ReviewCtlError)) throw e;
        row.last_error = "guarded review withdrawal outcome is unknown: " + e.message;
        writeLedger(args.ledger, rows);
        throw e;
      }
      if (result.returncode) {
        const rejected = rejectedWriteStatus(result);
        const text = failureMessage(result, "GitHub review dismissal failed");
        if (rejected !== null) {
          withdrawal.write_outcome = "rejected";
          withdrawal.verification = "write-rejected";
          withdrawal.http_status = rejected;
          row.last_error = `guarded review withdrawal was rejected (HTTP ${rejected}): ${text}`;
        } else {
          withdrawal.write_outcome = "unknown";
          withdrawal.verification = "write-outcome-unknown";
          row.last_error = "guarded review withdrawal outcome is unknown: " + text;
        }
        row.withdrawal = withdrawal;
        row.status = "error";
        writeLedger(args.ledger, rows);
        throw new ReviewCtlError(row.last_error);
      }
      if (response === null) throw new Error("AssertionError");
      withdrawal.dismissed_at = timestamp();
      withdrawal.response_node_id = response.node_id;
      withdrawal.write_outcome = "confirmed";
      withdrawal.verification = "pending-live-refresh";
      row.withdrawal = withdrawal;
      writeLedger(args.ledger, rows);
    }
    let post: Obj;
    let postReviews: Obj[];
    try {
      post = ghView(row.url);
      postReviews = ghReviews(row.url);
    } catch (e) {
      if (!(e instanceof ReviewCtlError)) throw e;
      withdrawal.verification = "dismissed-response-live-outcome-unknown";
      row.status = "error";
      row.last_error = "review dismissal was confirmed, but live verification failed: " + e.message;
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError(row.last_error);
    }
    const matching = postReviews.filter((r) => sameValue(r.id, withdrawal.response_node_id));
    if (
      matching.length !== 1 ||
      matching[0].state !== "DISMISSED" ||
      matching[0].commit?.oid !== args.head_sha
    ) {
      withdrawal.verification = "dismissed-response-live-review-unconfirmed";
      row.status = "error";
      row.last_error =
        "GitHub did not expose the exact dismissed review in the live pull-request review list";
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError(row.last_error);
    }
    withdrawal.verification = "confirmed";
    withdrawal.live_review_state = "DISMISSED";
    withdrawal.verified_at = timestamp();
    changeRequest.verification = "withdrawn";
    changeRequest.withdrawn_at = withdrawal.verified_at;
    row.change_request = changeRequest;
    row.withdrawal = withdrawal;
    const refsChanged = post.baseRefOid !== args.base_sha || post.headRefOid !== args.head_sha;
    if (refsChanged) {
      withdrawal.observed_base_sha = post.baseRefOid;
      withdrawal.observed_head_sha = post.headRefOid;
    }
    row.evidence_path = row.evidence_sha256 = row.decision = null;
    events.push(...applyLive(row, post));
    writeLedger(args.ledger, rows);
    return {
      events,
      result: {
        action: refsChanged ? "withdrawn_stale_ref" : "withdrawn",
        base_sha: args.base_sha,
        head_sha: args.head_sha,
        live_review_decision: post.reviewDecision ?? null,
        review_id: reviewId,
        review_url: expectedReviewUrl,
        url: row.url,
      },
    };
  });
  if (!out) return;
  for (const event of out.events) printJson(event);
  printJson(out.result);
}

export function commandReconcile(args: Args): void {
  requireWorkspaceLedger(args, "executed reconciliations require the workspace ledger");
  const evidence = args.evidence.trim();
  if (!evidence || [...evidence].length > 1024)
    throw new ReviewCtlError("reconciliation evidence must contain 1..1024 characters");
  const out = withLedgerLock(args.ledger, () => {
    const rows = readLedger(args.ledger);
    const row = findRow(rows, args.url);
    const events = syncRows(rows, row.url);
    if (syncFailed(events)) {
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError("live refresh failed; reconciliation is blocked");
    }
    const live = row.live;
    const key = args.action === "approve" ? "approval" : "change_request";
    const record: Obj = row[key] || {};
    const unknown =
      args.action === "approve"
        ? record.verification === "write-outcome-unknown"
        : record.write_outcome === "unknown";
    if (
      !sameValue(record.base_sha, live.baseRefOid) ||
      !sameValue(record.head_sha, live.headRefOid) ||
      !unknown
    ) {
      writeLedger(args.ledger, rows);
      throw new ReviewCtlError(
        `no current-ref unknown ${args.action} write is available to reconcile`,
      );
    }
    if (!args.execute) {
      writeLedger(args.ledger, rows);
      printJson({
        action: "reconcile_not_written",
        execute: false,
        review_action: args.action,
        url: row.url,
      });
      return null;
    }
    if (args.action === "approve") record.verification = "write-rejected";
    else record.write_outcome = "rejected";
    record.reconciled_at = timestamp();
    record.reconciliation = { outcome: "not-written", evidence };
    row[key] = record;
    row.last_error = null;
    const [action, reasons] = evaluate(row);
    row.decision = decisionFor(row, action, reasons);
    row.status = STATUS_FOR_ACTION[action] ?? row.status;
    writeLedger(args.ledger, rows);
    return { events, url: row.url };
  });
  if (!out) return;
  for (const event of out.events) printJson(event);
  printJson({ action: "reconciled_not_written", review_action: args.action, url: out.url });
}

/** Rebind a row whose confirmed-approval evidence broke, on unchanged refs. */
export function commandRecover(args: Args): void {
  requireWorkspaceLedger(args, "executed recoveries require the workspace ledger");
  const reason = args.evidence.trim();
  if (!reason || [...reason].length > 1024)
    throw new ReviewCtlError("recovery evidence must contain 1..1024 characters");
  const [workPath, workRel, payload, artifact] = readArtifactFile(args.artifact);
  validateArtifact(artifact, args.url);
  const digest = sha256(payload);
  const out = withLedgerLock(args.ledger, () => {
    const rows = readLedger(args.ledger);
    const row = findRow(rows, args.url);
    const approval: Obj = row.approval || {};
    if (approval.verification !== "post-approval-threads-and-live-state")
      throw new ReviewCtlError("row has no confirmed approval to recover");
    requireCurrentEvidence(row, artifact);
    const live = ghView(row.url);
    validateLive(row, live);
    if (
      live.state !== "OPEN" ||
      !sameValue(approval.base_sha, live.baseRefOid) ||
      !sameValue(approval.head_sha, live.headRefOid)
    )
      throw new ReviewCtlError("refs changed or PR is not open; re-review instead of recovering");
    if (!sameValue(deliveryPlanDigest(artifact.delivery), approval.delivery_plan_sha256))
      throw new ReviewCtlError("the approved delivery plan cannot be changed");
    bindLegacyReviews(row, live);
    const approvalLive = approval.standing_login === args.reviewer.toLowerCase() && standingReviewMatches(approval, live);
    const previous = {
      at: timestamp(),
      evidence_sha256: row.evidence_sha256 ?? null,
      verified_evidence_sha256: approval.verified_evidence_sha256 ?? null,
      reason,
    };
    const outcome = approvalLive ? "rebind-evidence" : "reset-dismissed-approval";
    if (!args.execute) {
      printJson({ action: "recover_not_written", execute: false, outcome, url: row.url });
      return null;
    }
    applyLive(row, live);
    if (approvalLive) requireFreshApprovalRead(row, artifact, digest);
    row.last_error = null;
    const [path, rel] = freezeArtifact(workPath, workRel, payload);
    row.evidence_path = rel;
    row.evidence_sha256 = digest;
    if (!("recoveries" in approval)) approval.recoveries = [];
    approval.recoveries.push(previous);
    if (!approvalLive) {
      approval.verification = "write-rejected";
      delete approval.verified_evidence_sha256;
    }
    row.approval = approval;
    let [action, reasons]: [string, string[]] = evaluate(row);
    if (approvalLive && action === "approve") {
      Object.assign(approval, { verified_evidence_sha256: digest, request_generation: row.request_generation ?? 0 });
      action = "approved";
      row.status = "approved";
      chmodSync(path, 0o444);
    } else row.status = STATUS_FOR_ACTION[action] ?? "queued";
    row.decision = decisionFor(row, action, reasons);
    writeLedger(args.ledger, rows);
    return { action, outcome, reasons, url: row.url };
  });
  if (out) printJson(out);
}

/** Pending CI first, since a review waits on it; then the longest unsynced. Rows whose last view stalled go last, so they cannot starve the rest. */
export function monitorOrder(rows: Obj[]): Obj[] {
  const rank = (r: Obj) => (/^gh pr view (timed out|returned truncated)/.test(r.last_error ?? "") ? 2 : (r.live?.checks ?? []).some((c: Obj) => c.state === "pending") ? 0 : 1);
  return [...rows].sort((a, b) => rank(a) - rank(b) || compareStrings(a.last_synced_at ?? "", b.last_synced_at ?? ""));
}

/** Syncs a chunk at a time and saves each one, so a slow pass, an outage or a restart keeps what was already fetched. */
export function monitorTick(ledger: string, view: Viewer = (url) => ghView(url, 15), probe?: Probe): Event[] {
  const marker = join(dirname(resolve(ledger)), "sync_outage");
  const prior = store.doc<any>(marker, null);
  const now = Date.now();
  if (!outageProbeDue(prior, now)) return [];
  const cachePath = join(dirname(resolve(ledger)), "monitor_view_cache");
  const targets = monitorOrder(readLedger(ledger).filter((r) => needsMonitor(r) && syncable(r)));
  const urls = targets.map((r) => r.url as string);
  const cache = readCache(cachePath);
  // Finished rows drop out; rows this pass does not reach keep their entry.
  const kept: Cache = Object.fromEntries(urls.filter((u) => cache[u]).map((u) => [u, cache[u]]));
  const viewer = cachedViewer(cache, kept, urls, view, probe, now);
  const all: Event[] = [];
  let down: Outage | null = null;
  for (let i = 0, stalls = 0; i < targets.length; i += CHUNK) {
    const apply = prefetchSync(targets.slice(i, i + CHUNK), viewer);
    writeCache(cachePath, kept);
    const { events, outage } = withLedgerLock(ledger, () => {
      const rows = readLedger(ledger);
      const result = monitorWithOutage(prior, now, () => apply(rows));
      writeLedger(ledger, rows);
      return result;
    });
    all.push(...events);
    down = outage;
    stalls = events.filter((e) => e.event === "SYNC_DEFERRED").length >= 2 ? stalls + 1 : 0;
    if (down || stalls >= 2 || events.some((e) => e.event === "SYNC_HALTED")) break;
  }
  if (down) store.setDoc(marker, down);
  else if (prior) store.deleteDoc(marker);
  return all;
}

export function commandMonitor(args: Args): void {
  for (const event of monitorTick(args.ledger)) printJson(event);
}
