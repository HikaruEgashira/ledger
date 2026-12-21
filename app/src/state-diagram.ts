// Renders the review-row state machine (docs/review-state-machine.md) to SVG with d3: `bun run diagram`.
import { linkHorizontal, path as d3path, scaleOrdinal } from "d3";
import { ALL_STATUSES } from "@hikae/ledger-core";

type Phase = "intake" | "pre_merge" | "delivery" | "terminal" | "pseudo";
export type Node = { id: string; col: number; row: number; phase: Phase; note?: string };
/** bend: pixels the curve bows down (negative: up) to clear nodes on the straight line. */
export type Edge = { from: string; to: string; label: string; detail?: string; bend?: number };

const START = "[start]";
/** Edges from the pre_merge box leave every status inside it. */
export const GROUP = "pre_merge";

// col = step from intake to completion (left to right), row = lane.
export const NODES: Node[] = [
  { id: START, col: 0, row: 2, phase: "pseudo" },
  { id: "candidate", col: 1, row: 1, phase: "intake" },
  { id: "dismissed", col: 1, row: 0, phase: "intake" },
  { id: "queued", col: 2, row: 2, phase: "pre_merge" },
  { id: "escalation", col: 2, row: 4, phase: "pre_merge", note: "escalate runner が決着" },
  { id: "waiting_ci", col: 3, row: 1, phase: "pre_merge" },
  { id: "changes_requested", col: 3, row: 3, phase: "pre_merge" },
  { id: "error", col: 3, row: 4, phase: "pre_merge" },
  { id: "ready_to_approve", col: 4, row: 2, phase: "pre_merge" },
  { id: "reviewing", col: 4, row: 4, phase: "pre_merge", note: "台帳では未使用" },
  { id: "approval_pending_verification", col: 5, row: 3, phase: "pre_merge" },
  { id: "approved", col: 6, row: 2, phase: "pre_merge" },
  // Delivery folds under pre_merge and runs left to right again.
  { id: "closed", col: 1, row: 6, phase: "terminal" },
  { id: "merged_waiting_release", col: 2, row: 7, phase: "delivery" },
  { id: "release_in_progress", col: 3, row: 7, phase: "delivery" },
  { id: "delivery_abandoned", col: 2, row: 9, phase: "terminal" },
  { id: "post_release_monitoring", col: 4, row: 6, phase: "delivery" },
  { id: "recovering", col: 4, row: 9, phase: "delivery" },
  { id: "recovered_monitoring", col: 5, row: 9, phase: "delivery" },
  { id: "completed", col: 6, row: 7, phase: "terminal" },
];

export const EDGES: Edge[] = [
  { from: START, to: "candidate", label: "poller", detail: "core.ts newRow" },
  { from: START, to: "queued", label: "依頼・scope", detail: "webhook の review_requested・scope（review.ts）、task worker の引き渡し（task-reviews.ts）" },
  { from: "candidate", to: "queued", label: "judge relevant", detail: "pr.ts judge" },
  { from: "candidate", to: "dismissed", label: "judge dismissed" },
  { from: "dismissed", to: "queued", label: "judge やり直し", detail: "commands.ts judge" },
  { from: "queued", to: "queued", label: "review", detail: "証拠なし・古い・draft 等" },
  { from: "queued", to: "waiting_ci", label: "wait_ci", detail: "CI pending・UNKNOWN mergeability だけが残る" },
  { from: "queued", to: "changes_requested", label: "request-changes" },
  { from: "queued", to: "ready_to_approve", label: "approve" },
  { from: "queued", to: "escalation", label: "escalation", detail: "escalate runner に引き継ぎ" },
  { from: "queued", to: "error", label: "失敗", detail: "同期・GitHub 書き込みの失敗" },
  { from: "error", to: "queued", label: "再評価" },
  { from: "changes_requested", to: "error", label: "失敗" },
  { from: "waiting_ci", to: "ready_to_approve", label: "CI green" },
  { from: "waiting_ci", to: "queued", label: "CI 完了・失敗", detail: "CI_INVALIDATED_DECISION" },
  { from: "ready_to_approve", to: "approval_pending_verification", label: "approve 投稿" },
  { from: "ready_to_approve", to: "approved", label: "live で承認確認" },
  { from: "approval_pending_verification", to: "approved", label: "承認後を確認" },
  { from: "approval_pending_verification", to: "error", label: "失敗" },
  { from: GROUP, to: "queued", label: "invalidate", detail: "head・base 更新、draft 化、PR 更新、新しい pending CI、再依頼、オーナーの回答" },
  { from: GROUP, to: "closed", label: "close" },
  { from: GROUP, to: "merged_waiting_release", label: "merge" },
  { from: "closed", to: "queued", label: "reopen・再依頼" },
  { from: "merged_waiting_release", to: "release_in_progress", label: "deploy 開始", detail: "deploy が merge を含む（review.ts）" },
  { from: "merged_waiting_release", to: "delivery_abandoned", label: "plan なし", detail: "承認済みの delivery plan なしで merge、release workflow がない" },
  { from: "merged_waiting_release", to: "completed", label: "deploy 成功", detail: "review.ts completeRelease", bend: 60 },
  { from: "release_in_progress", to: "post_release_monitoring", label: "release 成功" },
  { from: "release_in_progress", to: "recovering", label: "release 失敗" },
  { from: "release_in_progress", to: "completed", label: "deploy 成功", detail: "RELEASE_TIMEOUT 経過も含む" },
  { from: "release_in_progress", to: "delivery_abandoned", label: "3 日経過" },
  { from: "post_release_monitoring", to: "recovering", label: "劣化" },
  { from: "post_release_monitoring", to: "completed", label: "証跡そろう", detail: "deliveryctl.ts" },
  { from: "post_release_monitoring", to: "delivery_abandoned", label: "3 日経過" },
  { from: "recovering", to: "recovered_monitoring", label: "復旧" },
  { from: "recovered_monitoring", to: "completed", label: "証跡そろう" },
];

const GAP = 84;
const ROW_H = 92;
const PAD = 48;
const NODE_H = 34;
const FONT = 12;
const LABEL_FONT = 10.5;

/** Rough text width: CJK glyphs are about one em, the rest about 0.6 em. */
export const textWidth = (s: string, size: number) =>
  [...s].reduce((w, ch) => w + (/[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? size : size * 0.6), 0);

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const fill = scaleOrdinal<Phase, string>()
  .domain(["intake", "pre_merge", "delivery", "terminal", "pseudo"])
  .range(["#eef2ff", "#ecfdf5", "#fff7ed", "#f1f5f9", "#1f2937"]);

type Box = { x: number; y: number; w: number; h: number };

export function layout() {
  const box = new Map<string, Box>();
  const widthOf = (n: Node) => (n.phase === "pseudo" ? 16 : Math.max(textWidth(n.id, FONT) + 24, textWidth(n.note ?? "", 10) + 16, 96));
  // Each column is as wide as its widest node, so long status names never overlap.
  const cols = Math.max(...NODES.map((n) => n.col)) + 1;
  const colW = Array.from({ length: cols }, (_, c) => Math.max(16, ...NODES.filter((n) => n.col === c).map(widthOf)));
  const left = colW.map((_, c) => PAD + colW.slice(0, c).reduce((a, w) => a + w + GAP, 0));
  for (const n of NODES) {
    const pseudo = n.phase === "pseudo";
    const w = widthOf(n);
    const h = pseudo ? 16 : NODE_H + (n.note ? 14 : 0);
    const cx = left[n.col] + colW[n.col] / 2;
    const cy = PAD + 24 + n.row * ROW_H + ROW_H / 2;
    box.set(n.id, { x: cx - w / 2, y: cy - h / 2, w, h });
  }
  const inGroup = NODES.filter((n) => n.phase === "pre_merge").map((n) => box.get(n.id)!);
  const gx = Math.min(...inGroup.map((b) => b.x)) - 20;
  const gy = Math.min(...inGroup.map((b) => b.y)) - 30;
  const group: Box = {
    x: gx, y: gy,
    w: Math.max(...inGroup.map((b) => b.x + b.w)) + 20 - gx,
    h: Math.max(...inGroup.map((b) => b.y + b.h)) + 20 - gy,
  };
  box.set(GROUP, group);
  const width = left[cols - 1] + colW[cols - 1] + PAD;
  const height = PAD * 2 + 24 + (Math.max(...NODES.map((n) => n.row)) + 1) * ROW_H + 70;
  return { box, width, height };
}

const center = (b: Box) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

/** The point where the ray from b's center toward p leaves b. */
function port(b: Box, p: { x: number; y: number }) {
  const c = center(b);
  const dx = p.x - c.x, dy = p.y - c.y;
  if (!dx && !dy) return c;
  const t = Math.min(dx ? b.w / 2 / Math.abs(dx) : Infinity, dy ? b.h / 2 / Math.abs(dy) : Infinity);
  return { x: c.x + dx * t, y: c.y + dy * t };
}

function edgePath(e: Edge, box: Map<string, Box>): { d: string; mid: { x: number; y: number } } {
  const a = box.get(e.from)!, b = box.get(e.to)!;
  if (e.from === e.to) {
    const p = d3path();
    const x = a.x + a.w / 2 - 12, y = a.y;
    p.moveTo(x, y);
    p.bezierCurveTo(x - 8, y - 40, x + 32, y - 40, x + 24, y);
    return { d: p.toString(), mid: { x: x + 12, y: y - 38 } };
  }
  const ca = center(a), cb = center(b);
  // A group edge leaves the pre_merge box on the side facing its target.
  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
  const from = e.from !== GROUP ? port(a, cb)
    : cb.y > a.y + a.h ? { x: clamp(cb.x, a.x + 12, a.x + a.w - 12), y: a.y + a.h }
    : { x: a.x + a.w, y: clamp(cb.y, a.y + 12, a.y + a.h - 12) };
  const to = port(b, e.from === GROUP ? from : ca);
  if (e.to === GROUP || (e.from === GROUP && e.to === "queued")) {
    // invalidate: loop from the bottom of the box back into queued.
    const p = d3path();
    // invalidate: from the box's left edge back into queued, outside every inner node.
    const s = { x: a.x, y: a.y + a.h - 24 };
    const t = { x: b.x, y: b.y + b.h - 6 };
    p.moveTo(s.x, s.y);
    p.bezierCurveTo(s.x - 70, s.y, t.x - 70, t.y + 10, t.x, t.y);
    return { d: p.toString(), mid: { x: s.x - 46, y: (s.y + t.y) / 2 + 20 } };
  }
  if (e.bend) {
    const p = d3path();
    const s = { x: a.x + a.w / 2, y: a.y + a.h }, t = { x: b.x + b.w / 2, y: b.y + b.h };
    const peak = Math.max(s.y, t.y) + e.bend;
    p.moveTo(s.x, s.y);
    p.bezierCurveTo(s.x, peak, t.x, peak, t.x, t.y);
    return { d: p.toString(), mid: { x: s.x + (t.x - s.x) * 0.7, y: s.y + (peak - s.y) * 0.75 } };
  }
  const horizontal = Math.abs(to.x - from.x) >= Math.abs(to.y - from.y);
  const d = horizontal
    ? linkHorizontal<unknown, { x: number; y: number }>().x((p) => p.x).y((p) => p.y)({ source: from, target: to } as any)!
    : (() => {
        const p = d3path();
        const my = (from.y + to.y) / 2;
        p.moveTo(from.x, from.y);
        p.bezierCurveTo(from.x, my, to.x, my, to.x, to.y);
        return p.toString();
      })();
  return { d, mid: { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 } };
}

export function render(): string {
  const { box, width, height } = layout();
  const out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" font-family="-apple-system, 'Hiragino Sans', 'Noto Sans JP', sans-serif">`);
  out.push(`<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0L10,5L0,10z" fill="#475569"/></marker></defs>`);
  out.push(`<rect width="100%" height="100%" fill="#ffffff"/>`);
  out.push(`<text x="${PAD}" y="${PAD - 8}" font-size="16" font-weight="600" fill="#0f172a">レビュー行の状態遷移（pull_requests.status）</text>`);
  const g = box.get(GROUP)!;
  out.push(`<rect x="${g.x}" y="${g.y}" width="${g.w}" height="${g.h}" rx="14" fill="#f8fafc" stroke="#94a3b8" stroke-dasharray="6 4"/>`);
  out.push(`<text x="${g.x + 12}" y="${g.y + 18}" font-size="12" font-weight="600" fill="#334155">pre_merge（PRE_MERGE）</text>`);

  const labels: string[] = [];
  for (const e of EDGES) {
    const { d, mid } = edgePath(e, box);
    const title = esc(`${e.from} → ${e.to}${e.label ? `: ${e.label}` : ""}${e.detail ? `（${e.detail}）` : ""}`);
    out.push(`<path d="${d}" fill="none" stroke="#64748b" stroke-width="1.3" marker-end="url(#arrow)"><title>${title}</title></path>`);
    if (!e.label) continue;
    const w = textWidth(e.label, LABEL_FONT) + 8;
    labels.push(`<g><title>${title}</title><rect x="${mid.x - w / 2}" y="${mid.y - 8}" width="${w}" height="15" rx="3" fill="#ffffff" fill-opacity="0.92"/><text x="${mid.x}" y="${mid.y + 3.5}" font-size="${LABEL_FONT}" text-anchor="middle" fill="#334155">${esc(e.label)}</text></g>`);
  }
  for (const n of NODES) {
    const b = box.get(n.id)!;
    if (n.phase === "pseudo") {
      const c = center(b);
      out.push(`<circle cx="${c.x}" cy="${c.y}" r="8" fill="${fill(n.phase)}"/>`);
      continue;
    }
    const dashed = n.id === "reviewing" ? ` stroke-dasharray="4 3"` : "";
    out.push(`<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="8" fill="${fill(n.phase)}" stroke="#cbd5e1"${dashed}/>`);
    const ty = b.y + (n.note ? 15 : b.h / 2 + 4);
    out.push(`<text x="${b.x + b.w / 2}" y="${ty}" font-size="${FONT}" text-anchor="middle" fill="#0f172a">${esc(n.id)}</text>`);
    if (n.note) out.push(`<text x="${b.x + b.w / 2}" y="${ty + 15}" font-size="10" text-anchor="middle" fill="#64748b">${esc(n.note)}</text>`);
  }
  out.push(...labels);
  const legend: [Phase, string][] = [["intake", "取り込み"], ["pre_merge", "merge 前"], ["delivery", "release・監視"], ["terminal", "終端（これ以上動かない）"]];
  legend.forEach(([p, name], i) => {
    const x = PAD + i * 130, y = height - 30;
    out.push(`<rect x="${x}" y="${y - 11}" width="14" height="14" rx="3" fill="${fill(p)}" stroke="#cbd5e1"/><text x="${x + 20}" y="${y}" font-size="11" fill="#334155">${name}</text>`);
  });
  out.push(`<text x="${width - PAD}" y="${height - 30}" font-size="10.5" text-anchor="end" fill="#64748b">辺にカーソルを当てると遷移を起こすコードが出ます</text>`);
  out.push(`</svg>`);
  return out.join("\n") + "\n";
}

/** Statuses in core that the diagram does not draw, and drawn ids core does not know. */
export function drift(): { missing: string[]; unknown: string[] } {
  const drawn = new Set(NODES.filter((n) => n.phase !== "pseudo").map((n) => n.id));
  const known = new Set<string>(ALL_STATUSES);
  return {
    missing: [...known].filter((s) => !drawn.has(s)),
    unknown: [...drawn].filter((s) => !known.has(s)),
  };
}

if (import.meta.main) {
  const { missing, unknown } = drift();
  if (missing.length || unknown.length) {
    console.error(`diagram out of sync with ALL_STATUSES: missing ${missing.join(", ") || "-"}; unknown ${unknown.join(", ") || "-"}`);
    process.exit(1);
  }
  const target = process.argv[2];
  if (target) await Bun.write(target, render());
  else process.stdout.write(render());
}
