// Renders a diagram spec to a static SVG with d3. Every figure in the docs goes through here (build.ts).
import { linkHorizontal, pathRound } from "d3";

export type Phase = { id: string; label: string; fill: string };
export type Node = {
  id: string;
  /** Text shown; defaults to id. "\n" breaks lines. */
  label?: string;
  col: number;
  row: number;
  phase: string;
  note?: string;
  shape?: "box" | "start" | "store";
  dashed?: boolean;
};
/** A dashed box around its members; edges may start from it as if from every member. */
export type Group = { id: string; label: string; members: string[]; /** Margin around members; an outer group needs more than the groups inside it. */ pad?: number };
export type Edge = {
  from: string;
  to: string;
  label: string;
  detail?: string;
  /** Pixels the curve bows to the right of its direction (negative: left), to clear what lies on the straight line. */
  bend?: number;
  /** Leave the group's left edge and loop back into the target from the left. */
  loopLeft?: boolean;
};
export type Spec = { title: string; hint?: string; phases: Phase[]; nodes: Node[]; groups?: Group[]; edges: Edge[] };

const GAP = 104;
const ROW_H = 92;
const PAD = 48;
/** Left margin: room for edges that loop out of a group's left side. */
const LEFT = 110;
const NODE_H = 34;
const LINE_H = 15;
const FONT = 12;
const LABEL_FONT = 10.5;

/** Rough text width: CJK glyphs are about one em, the rest about 0.6 em. */
export const textWidth = (s: string, size: number) =>
  [...s].reduce((w, ch) => w + (/[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? size : size * 0.6), 0);

/** Decimal places kept for every coordinate written to the SVG. Full doubles differ in the last digit across
 * platforms (Math.hypot is not correctly rounded everywhere), which made the committed figures host-dependent. */
const DIGITS = 3;
const SCALE = 10 ** DIGITS;
/** A number as written to the SVG: DIGITS decimals at most, and never "-0". */
export const coord = (v: number) => String(Math.round(v * SCALE) / SCALE || 0);
/** Template tag for SVG markup: numbers go through coord(), strings are kept as they are. */
const svg = (parts: TemplateStringsArray, ...values: (string | number)[]) =>
  parts.reduce((out, part, i) => out + (typeof values[i - 1] === "number" ? coord(values[i - 1] as number) : values[i - 1]) + part);

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const lines = (n: Node) => (n.label ?? n.id).split("\n");

type Box = { x: number; y: number; w: number; h: number };
type Pt = { x: number; y: number };

export function layout(spec: Spec) {
  const box = new Map<string, Box>();
  const widthOf = (n: Node) =>
    n.shape === "start" ? 16 : Math.max(...lines(n).map((l) => textWidth(l, FONT) + 24), textWidth(n.note ?? "", 10) + 16, 96);
  const heightOf = (n: Node) => (n.shape === "start" ? 16 : NODE_H + (lines(n).length - 1) * LINE_H + (n.note ? 14 : 0) + (n.shape === "store" ? 10 : 0));
  // Each column is as wide as its widest node, so long names never overlap.
  const cols = Math.max(...spec.nodes.map((n) => n.col)) + 1;
  const colW = Array.from({ length: cols }, (_, c) => Math.max(16, ...spec.nodes.filter((n) => n.col === c).map(widthOf)));
  const left = colW.map((_, c) => LEFT + colW.slice(0, c).reduce((a, w) => a + w + GAP, 0));
  for (const n of spec.nodes) {
    const w = widthOf(n), h = heightOf(n);
    const cx = left[n.col] + colW[n.col] / 2;
    const cy = PAD + 24 + n.row * ROW_H + ROW_H / 2;
    box.set(n.id, { x: cx - w / 2, y: cy - h / 2, w, h });
  }
  for (const g of spec.groups ?? []) {
    // Members may be groups listed earlier, so nesting is drawn inside out.
    const inner = g.members.map((m) => box.get(m)!);
    const pad = g.pad ?? 20;
    const gx = Math.min(...inner.map((b) => b.x)) - pad;
    const gy = Math.min(...inner.map((b) => b.y)) - pad - 10;
    box.set(g.id, {
      x: gx, y: gy,
      w: Math.max(...inner.map((b) => b.x + b.w)) + pad - gx,
      h: Math.max(...inner.map((b) => b.y + b.h)) + pad - gy,
    });
  }
  const width = left[cols - 1] + colW[cols - 1] + PAD;
  const bottom = Math.max(...[...box.values()].map((b) => b.y + b.h));
  return { box, width, height: bottom + 90 };
}

const center = (b: Box): Pt => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/** The point where the ray from b's center toward p leaves b. */
function port(b: Box, p: Pt): Pt {
  const c = center(b);
  const dx = p.x - c.x, dy = p.y - c.y;
  if (!dx && !dy) return c;
  const t = Math.min(dx ? b.w / 2 / Math.abs(dx) : Infinity, dy ? b.h / 2 / Math.abs(dy) : Infinity);
  return { x: c.x + dx * t, y: c.y + dy * t };
}

function edgePath(e: Edge, box: Map<string, Box>, groups: Set<string>): { d: string; mid: Pt } {
  const a = box.get(e.from)!, b = box.get(e.to)!;
  const p = pathRound(DIGITS);
  if (e.from === e.to) {
    const x = a.x + a.w / 2 - 12, y = a.y;
    p.moveTo(x, y);
    p.bezierCurveTo(x - 8, y - 40, x + 32, y - 40, x + 24, y);
    return { d: p.toString(), mid: { x: x + 12, y: y - 38 } };
  }
  if (e.loopLeft) {
    const s = { x: a.x, y: a.y + a.h - 24 }, t = { x: b.x, y: b.y + b.h - 6 };
    p.moveTo(s.x, s.y);
    p.bezierCurveTo(s.x - 70, s.y, t.x - 70, t.y + 10, t.x, t.y);
    return { d: p.toString(), mid: { x: s.x - 46, y: (s.y + t.y) / 2 + 20 } };
  }
  const cb = center(b);
  // A group edge leaves the group box on the side facing its target.
  const from = !groups.has(e.from) ? port(a, cb)
    : cb.y > a.y + a.h ? { x: clamp(cb.x, a.x + 12, a.x + a.w - 12), y: a.y + a.h }
    : { x: a.x + a.w, y: clamp(cb.y, a.y + 12, a.y + a.h - 12) };
  const to = port(b, groups.has(e.from) ? from : center(a));
  if (e.bend) {
    // Quadratic through a control point off the chord; the curve's apex sits bend px from it.
    const dx = to.x - from.x, dy = to.y - from.y, len = Math.hypot(dx, dy) || 1;
    const n = { x: -dy / len, y: dx / len };
    const m = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
    p.moveTo(from.x, from.y);
    p.quadraticCurveTo(m.x + n.x * e.bend * 2, m.y + n.y * e.bend * 2, to.x, to.y);
    return { d: p.toString(), mid: { x: m.x + n.x * e.bend, y: m.y + n.y * e.bend } };
  }
  const horizontal = Math.abs(to.x - from.x) >= Math.abs(to.y - from.y);
  if (horizontal) {
    const d = linkHorizontal<unknown, Pt>().x((q) => q.x).y((q) => q.y)({ source: from, target: to } as any)!;
    return { d, mid: { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 } };
  }
  const my = (from.y + to.y) / 2;
  p.moveTo(from.x, from.y);
  p.bezierCurveTo(from.x, my, to.x, my, to.x, to.y);
  return { d: p.toString(), mid: { x: (from.x + to.x) / 2, y: my } };
}

function nodeSvg(n: Node, b: Box, fill: string): string[] {
  const c = center(b);
  if (n.shape === "start") return [svg`<circle cx="${c.x}" cy="${c.y}" r="8" fill="${fill}"/>`];
  const out: string[] = [];
  const dashed = n.dashed ? ` stroke-dasharray="4 3"` : "";
  if (n.shape === "store") {
    // A cylinder: body plus top ellipse.
    const ry = 6;
    out.push(svg`<path d="M${b.x},${b.y + ry}v${b.h - 2 * ry}a${b.w / 2},${ry} 0 0 0 ${b.w},0v${-(b.h - 2 * ry)}" fill="${fill}" stroke="#cbd5e1"${dashed}/>`);
    out.push(svg`<ellipse cx="${c.x}" cy="${b.y + ry}" rx="${b.w / 2}" ry="${ry}" fill="${fill}" stroke="#cbd5e1"/>`);
  } else out.push(svg`<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="8" fill="${fill}" stroke="#cbd5e1"${dashed}/>`);
  const ls = lines(n);
  const textH = ls.length * LINE_H + (n.note ? 14 : 0);
  let y = c.y - textH / 2 + LINE_H - 3 + (n.shape === "store" ? 5 : 0);
  for (const l of ls) {
    out.push(svg`<text x="${c.x}" y="${y}" font-size="${FONT}" text-anchor="middle" fill="#0f172a">${esc(l)}</text>`);
    y += LINE_H;
  }
  if (n.note) out.push(svg`<text x="${c.x}" y="${y}" font-size="10" text-anchor="middle" fill="#64748b">${esc(n.note)}</text>`);
  return out;
}

export function render(spec: Spec): string {
  const { box, width, height } = layout(spec);
  const fill = new Map(spec.phases.map((p) => [p.id, p.fill]));
  const groups = new Set((spec.groups ?? []).map((g) => g.id));
  const name = (id: string) => spec.nodes.find((n) => n.id === id)?.label?.replace(/\n/g, " ") ?? spec.groups?.find((g) => g.id === id)?.label ?? id;
  const out: string[] = [];
  out.push(svg`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" font-family="-apple-system, 'Hiragino Sans', 'Noto Sans JP', sans-serif">`);
  out.push(`<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0L10,5L0,10z" fill="#475569"/></marker></defs>`);
  out.push(`<rect width="100%" height="100%" fill="#ffffff"/>`);
  out.push(svg`<text x="${PAD}" y="${PAD - 8}" font-size="16" font-weight="600" fill="#0f172a">${esc(spec.title)}</text>`);
  for (const g of [...(spec.groups ?? [])].reverse()) {
    const b = box.get(g.id)!;
    out.push(svg`<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="14" fill="#f8fafc" stroke="#94a3b8" stroke-dasharray="6 4"/>`);
    out.push(svg`<text x="${b.x + 12}" y="${b.y + 18}" font-size="12" font-weight="600" fill="#334155">${esc(g.label)}</text>`);
  }
  const labels: string[] = [];
  for (const e of spec.edges) {
    const { d, mid } = edgePath(e, box, groups);
    const title = esc(`${name(e.from)} → ${name(e.to)}${e.label ? `: ${e.label}` : ""}${e.detail ? ` / ${e.detail}` : ""}`);
    out.push(svg`<path d="${d}" fill="none" stroke="#64748b" stroke-width="1.3" marker-end="url(#arrow)"><title>${title}</title></path>`);
    if (!e.label) continue;
    const w = textWidth(e.label, LABEL_FONT) + 8;
    labels.push(svg`<g><title>${title}</title><rect x="${mid.x - w / 2}" y="${mid.y - 8}" width="${w}" height="15" rx="3" fill="#ffffff" fill-opacity="0.92"/><text x="${mid.x}" y="${mid.y + 3.5}" font-size="${LABEL_FONT}" text-anchor="middle" fill="#334155">${esc(e.label)}</text></g>`);
  }
  for (const n of spec.nodes) out.push(...nodeSvg(n, box.get(n.id)!, fill.get(n.phase) ?? "#ffffff"));
  out.push(...labels);
  let x = PAD;
  for (const p of spec.phases.filter((q) => q.label)) {
    const y = height - 30;
    out.push(svg`<rect x="${x}" y="${y - 11}" width="14" height="14" rx="3" fill="${p.fill}" stroke="#cbd5e1"/><text x="${x + 20}" y="${y}" font-size="11" fill="#334155">${esc(p.label)}</text>`);
    x += 20 + textWidth(p.label, 11) + 28;
  }
  if (spec.hint) out.push(svg`<text x="${width - PAD}" y="${height - 30}" font-size="10.5" text-anchor="end" fill="#64748b">${esc(spec.hint)}</text>`);
  out.push(`</svg>`);
  return out.join("\n") + "\n";
}

/** Edge endpoints that name neither a node nor a group. */
export function dangling(spec: Spec): string[] {
  const ids = new Set([...spec.nodes.map((n) => n.id), ...(spec.groups ?? []).map((g) => g.id)]);
  return spec.edges.flatMap((e) => [e.from, e.to]).filter((id) => !ids.has(id));
}
