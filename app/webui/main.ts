import {
  aggregate,
  niceMax,
  SERIES,
  STAGES,
  type Card,
  type Point,
  type Unit,
} from "./dashboard.ts";
import { plan, reports } from "./timeline.ts";
import { countErrors, filterLogs, groupLogs, inRange, linkKey, linkLabel, normalizeEntry, setSources, type LevelFilter, type LogEntry, type Range } from "./logfilter.ts";

const COLUMNS = [
  ["queued", "--gray"],
  ["in_progress", "--blue"],
  ["reviewing", "--yellow"],
  ["waiting_ci", "--yellow"],
  ["changes_requested", "--red"],
  ["ready_to_approve", "--blue"],
  ["approval_pending_verification", "--blue"],
  ["approved", "--green"],
  ["human_required", "--red"],
  ["error", "--red"],
  ["merged_waiting_release", "--accent"],
  ["release_in_progress", "--accent"],
  ["post_release_monitoring", "--accent"],
  ["recovering", "--red"],
  ["recovered_monitoring", "--accent"],
  ["completed", "--green"],
  ["closed", "--gray"],
  ["delivery_abandoned", "--gray"],
  ["mine_review_requested", "--yellow"],
  ["mine_changes_requested", "--red"],
  ["mine_ready_to_merge", "--green"],
];
const collapsed = new Set(["completed", "closed", "delivery_abandoned"]);
const kinds = new Set<string>(JSON.parse(localStorage.getItem("kinds") ?? '["review","authored"]'));
const state: { view: string; unit: Unit; author: string; level: LevelFilter; source: string; q: string; group: string; range: Range; link: string } = {
  view: ["#dash", "#log", "#decide"].includes(location.hash) ? location.hash.slice(1) : "board",
  unit: "day",
  author: "",
  level: "error",
  group: "on",
  range: "h",
  source: "",
  q: "",
  link: "",
};
let last: Card[] = [];
let logs: LogEntry[] = [];
const el = (tag: string, cls?: string | null, text?: string | number | null): HTMLElement => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};
const svgEl = (tag: string, attrs: Record<string, string | number>): SVGElement => {
  const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const k in attrs) n.setAttribute(k, String(attrs[k]));
  return n;
};
const avatar = (login: string) => {
  const i = el("img", "avatar") as HTMLImageElement;
  i.src = `https://github.com/${encodeURIComponent(login)}.png?size=32`;
  i.alt = login;
  i.title = login;
  i.loading = "lazy";
  return i;
};
const tip = document.getElementById("tip")!;
function showTip(e: MouseEvent, title: string, rows: [string, string, number][]) {
  tip.replaceChildren(
    el("div", null, title),
    ...rows.map(([name, color, v]) => {
      const d = el("div");
      const sw = el("span", "sw");
      sw.style.background = `var(${color})`;
      d.append(sw, el("span", null, name), el("b", null, v));
      return d;
    }),
  );
  tip.style.display = "block";
  tip.style.left = Math.min(e.clientX + 12, innerWidth - tip.offsetWidth - 8) + "px";
  tip.style.top = e.clientY + 12 + "px";
}
const hideTip = () => {
  tip.style.display = "none";
};

const column = (r: Card) => (r.queue?.state === "running" ? "in_progress" : r.status);
const ago = (iso: string | null) => (iso ? `${Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000))}m` : "");
function queueTag(r: Card): HTMLElement | null {
  const q = r.queue;
  if (!q) return null;
  if (q.state === "running") return el("span", "tag run", `running ${ago(q.started_at)} · ${q.attempts}/3`);
  if (q.state === "done") return el("span", "tag", "reviewed · waiting for PR change");
  if (q.state === "exhausted") return el("span", "tag err", `retry exhausted ${q.attempts}/3`);
  if (q.attempts > 0 && q.next_at) return el("span", "tag warn", `retry ${q.attempts}/3 @ ${fmtJst(q.next_at).slice(11, 16)}`);
  return el("span", "tag", "waiting");
}
function showLogsFor(link: string) {
  Object.assign(state, { view: "log", link, level: "all", range: "m", source: "", q: "" });
  (document.getElementById("source") as HTMLSelectElement).value = "";
  (document.getElementById("q") as HTMLInputElement).value = "";
  history.replaceState(null, "", "#log");
  render();
}// Right sidebar: progress steps and timestamped reports for the selected card; the title opens the ticket.
let side: string | null = null;
function openSide(url: string | null) {
  side = url;
  if (url) void loadSummary(url), void loadTodos(url), void loadChat(url);
  render();
}
// Agentic summary written by the worker itself right after its session ended (session_summary).
const summaries = new Map<string, { at: string; text: string } | null>();
async function loadSummary(url: string) {
  try {
    const res = await fetch(`/api/summary?url=${encodeURIComponent(url)}`, { cache: "no-store" });
    if (!res.ok) return;
    summaries.set(url, await res.json());
    if (side === url) render();
  } catch {}
}
// Worker's own todo list for its latest attempt.
const todos = new Map<string, { subject: string; status: string; activeForm?: string }[]>();
async function loadTodos(url: string) {
  try {
    const res = await fetch(`/api/todos?url=${encodeURIComponent(url)}`, { cache: "no-store" });
    if (!res.ok) return;
    todos.set(url, await res.json());
    if (side === url) render();
  } catch {}
}
// Chat: linked Slack threads verbatim from the local store; the box is kept across renders so typing survives polling.
type ChatMsg = { ts: string; user: string; name: string; at: string; text: string };
type ChatThread = { id: string; url: string; title: string; fetched_at: string | null; messages: ChatMsg[] };
const chatBox = el("div", "side-chat");
let chatFor: string | null = null;
async function chatPost(path: string, body: unknown): Promise<Response> {
  return fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
async function loadChat(url: string, refresh = false) {
  if (chatFor !== url) chatBox.replaceChildren(), (chatFor = url);
  try {
    const res = await fetch(`/api/chat?url=${encodeURIComponent(url)}`, { cache: "no-store" });
    const cached: ChatThread[] = res.ok ? await res.json() : [];
    if (side === url) drawChat(url, cached);
    // Opening a card re-reads Slack only when the stored copy is missing or older than 10 minutes.
    if (!refresh && !cached.some((t) => !t.fetched_at || Date.now() - Date.parse(t.fetched_at) > 600_000)) return;
    chatBox.querySelector(".chat-status")?.replaceChildren("Slack から取得中…");
    const r = await chatPost("/api/chat/refresh", { url });
    if (side !== url) return;
    if (r.ok) drawChat(url, await r.json());
    else chatBox.querySelector(".chat-status")?.replaceChildren(`取得失敗: ${await r.text()}`);
  } catch {}
}
function drawChat(url: string, threads: ChatThread[]) {
  if (!threads.length) return chatBox.replaceChildren();
  const drafts = new Map([...chatBox.querySelectorAll<HTMLTextAreaElement>("textarea")].map((t) => [t.dataset.id!, t.value]));
  const head = el("h3", null, "チャット");
  const reload = el("button", "chat-reload", "更新");
  reload.onclick = () => void loadChat(url, true);
  head.append(" ", reload);
  const nodes: HTMLElement[] = [head, el("div", "side-sub chat-status")];
  for (const t of threads) {
    const link = el("a", "side-sub", t.fetched_at ? `取得 ${fmtJst(t.fetched_at).slice(5, 16)}` : "未取得（更新で取得）") as HTMLAnchorElement;
    link.href = t.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    const list = el("ol", "chat-msgs");
    for (const m of t.messages) {
      const li = el("li");
      li.append(el("div", "chat-meta", `${m.name} · ${m.at}`), el("div", "chat-text", m.text));
      list.append(li);
    }
    const form = el("form", "chat-form") as HTMLFormElement;
    const box = el("textarea") as HTMLTextAreaElement;
    box.dataset.id = t.id;
    box.rows = 3;
    box.placeholder = "スレッドに返信";
    box.value = drafts.get(t.id) ?? "";
    const send = el("button", null, "送信") as HTMLButtonElement;
    send.type = "submit";
    const status = el("span", "side-sub");
    form.append(box, send, status);
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (!box.value.trim()) return;
      send.disabled = true;
      status.textContent = "送信中…";
      const r = await chatPost("/api/chat/send", { id: t.id, text: box.value }).catch(() => null);
      send.disabled = false;
      if (!r?.ok) return void (status.textContent = `送信失敗: ${r ? await r.text() : "network"}`);
      box.value = "";
      void loadChat(url);
    };
    nodes.push(link, list, form);
  }
  chatBox.replaceChildren(...nodes);
}
// Decide items are not always on the board: fall back to what the pending decision knows.
function sideCard(url: string): Card | undefined {
  const c = last.find((r) => r.url === url);
  if (c) return c;
  const p = pending.find((x) => x.url === url);
  if (!p) return undefined;
  return {
    url: p.url, repository: p.repository, pr_number: p.pr_number, status: p.reason, priority: null, title: p.title,
    author: null, action: null, last_error: null, updated_at: null, added_at: null, approved_at: null,
    changes_requested_at: null, merged_at: null, completed_at: null,
  };
}
function renderSide() {
  const root = document.getElementById("side")!;
  const r = side ? sideCard(side) : undefined;
  document.body.classList.toggle("side", !!r);
  if (!r) return root.replaceChildren();
  const p = plan(r);
  const head = el("div", "side-head");
  const title = el("a", "side-title", r.title || linkLabel(r.url)) as HTMLAnchorElement;
  title.href = r.url;
  title.target = "_blank";
  title.rel = "noopener noreferrer";
  const close = el("button", "side-close", "×");
  close.onclick = () => openSide(null);
  head.append(title, close);
  const sub = el("div", "side-sub", `${r.pr_number ? `${r.repository}#${r.pr_number}` : r.repository} · ${r.status}`);
  const prog = el("div", "side-prog");
  prog.append(el("span", null, "進捗"), el("b", null, `${p.progress}%`));
  const bar = el("div", "side-bar");
  const fill = el("span");
  fill.style.width = `${p.progress}%`;
  bar.append(fill);
  const steps = el("ol", "side-steps");
  for (const s of p.steps) steps.append(el("li", s.state, s.label));
  const rep = reports(r, logs, linkKey);
  const feed = el("ol", "side-feed");
  for (const x of rep) {
    const li = el("li", x.level);
    li.append(el("time", null, fmtJst(x.ts).slice(5, 16)), el("span", null, x.text));
    feed.append(li);
  }
  const more = el("button", "side-more", "ログで開く");
  more.onclick = () => showLogsFor(r.url);
  const sum = summaries.get(r.url);
  const summary = sum ? [el("h3", null, `サマリ · ${fmtJst(sum.at).slice(5, 16)}`), el("div", "side-summary", sum.text)] : [];
  const td = todos.get(r.url) ?? [];
  const todoList = el("ol", "side-todos");
  for (const t of td) todoList.append(el("li", t.status, t.status === "in_progress" && t.activeForm ? t.activeForm : t.subject));
  const todo = td.length ? [el("h3", null, `Todo · ${td.filter((t) => t.status === "completed").length}/${td.length}`), todoList] : [];
  root.replaceChildren(head, sub, prog, bar, steps, ...todo, ...summary, chatBox, el("h3", null, "レポート"), rep.length ? feed : el("div", "side-sub", "レポートなし"), more);
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && side) openSide(null);
});

function renderBoard(rows: Card[]) {
  const known = new Set(COLUMNS.map((c) => c[0]));
  const extra = [...new Set(rows.map(column).filter((s) => !known.has(s)))].map((s) => [
    s,
    "--gray",
  ]);
  document.getElementById("board")!.replaceChildren(
    ...[...COLUMNS, ...extra].map(([status, color]) => {
      const items = rows
        .filter((r) => column(r) === status)
        .sort(
          (a, b) =>
            (b.priority ?? 0) - (a.priority ?? 0) ||
            (b.updated_at ?? "").localeCompare(a.updated_at ?? ""),
        );
      const col = el(
        "section",
        "col" + (items.length ? "" : " empty") + (collapsed.has(status) ? " collapsed" : ""),
      );
      const head = el("header");
      const dot = el("span", "dot");
      dot.style.color = `var(${color})`;
      head.onclick = () => {
        if (!collapsed.delete(status)) collapsed.add(status);
        render();
      };
      head.append(dot, el("span", "name", status), el("span", "count", items.length));
      const list = el("div", "cards");
      if (!collapsed.has(status))
        for (const r of items) {
          const card = el("div", "card" + (r.queue?.state === "running" ? " running" : "") + (r.kind === "authored" ? " mine" : ""));
          card.onclick = () => openSide(r.url);
          if (r.url === side) card.classList.add("selected");
          const meta = el("div", "meta");
          const ref = el("span", "ref");
          const link = el("a", null, r.pr_number ? `${r.repository.split("/")[1]}#${r.pr_number}` : r.repository) as HTMLAnchorElement;
          link.href = r.url;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.onclick = (e) => e.stopPropagation();
          ref.append(link);
          meta.append(ref);
          if (r.author) meta.append(avatar(r.author));
          card.append(meta, el("div", "title", r.title ?? ""));
          const tags = el("div", "tags");
          const qt = queueTag(r);
          if (qt) tags.append(qt);
          if (r.action) tags.append(el("span", "tag", r.action));
          if (r.last_error) {
            const t = el("span", "tag err", "!");
            t.title = r.last_error;
            tags.append(t);
          }
          if (tags.childElementCount) card.append(tags);
          list.append(card);
        }
      col.append(head, list);
      return col;
    }),
  );
}

function frame(data: Point[], max: number, H: number) {
  const W = 960,
    L = 32,
    B = 20,
    svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}` });
  const y = (v: number) => H - B - (v / max) * (H - B - 8);
  for (let i = 0; i <= 4; i++) {
    const v = (max / 4) * i;
    svg.append(svgEl("line", { class: "grid", x1: L, x2: W, y1: y(v), y2: y(v) }));
    const t = svgEl("text", { x: L - 6, y: y(v) + 4, "text-anchor": "end" });
    t.textContent = String(Math.round(v));
    svg.append(t);
  }
  const step = (W - L) / data.length,
    cx = (i: number) => L + step * (i + 0.5);
  const every = Math.ceil(data.length / 12);
  data.forEach((d, i) => {
    if (i % every) return;
    const t = svgEl("text", { x: cx(i), y: H - 4, "text-anchor": "middle" });
    t.textContent = d.label;
    svg.append(t);
  });
  return { svg, y, step, cx, L, W, H, B };
}
function flow(data: Point[]) {
  const total = (d: Point) => STAGES.reduce((a, [k]) => a + d.stage[k], 0);
  const f = frame(data, niceMax(Math.max(1, ...data.map(total))), 260);
  const tops = data.map((d) => {
    let acc = 0;
    return STAGES.map(([k]) => (acc += d.stage[k]));
  });
  STAGES.forEach(([, c], j) => {
    const upper = data.map((d, i) => `${f.cx(i)},${f.y(tops[i][j])}`);
    const lower = data.map((d, i) => `${f.cx(i)},${f.y(j ? tops[i][j - 1] : 0)}`).reverse();
    f.svg.append(
      svgEl("polygon", {
        points: [...upper, ...lower].join(" "),
        fill: `var(${c})`,
        "fill-opacity": 0.85,
      }),
    );
  });
  f.svg.append(
    svgEl("polyline", {
      points: data.map((d, i) => `${f.cx(i)},${f.y(d.open)}`).join(" "),
      fill: "none",
      stroke: "var(--text)",
      "stroke-width": 2,
      "stroke-dasharray": "4 3",
    }),
  );
  const cross = svgEl("line", {
    x1: 0,
    x2: 0,
    y1: 8,
    y2: f.H - f.B,
    stroke: "var(--faint)",
    "stroke-width": 1,
    visibility: "hidden",
  });
  f.svg.append(cross);
  data.forEach((d, i) => {
    const hit = svgEl("rect", {
      x: f.cx(i) - f.step / 2,
      y: 0,
      width: f.step,
      height: f.H - f.B,
      fill: "transparent",
    });
    hit.onmousemove = (e) => {
      cross.setAttribute("x1", String(f.cx(i)));
      cross.setAttribute("x2", String(f.cx(i)));
      cross.setAttribute("visibility", "visible");
      showTip(e, d.label, [
        ["open", "--text", d.open],
        ...[...STAGES].reverse().map(([k, c]): [string, string, number] => [label(k), c, d.stage[k]]),
      ]);
    };
    hit.onmouseleave = () => {
      cross.setAttribute("visibility", "hidden");
      hideTip();
    };
    f.svg.append(hit);
  });
  return f.svg;
}
// Display names cover PRs, Jira issues and Slack threads alike; keys stay as stored.
const LABEL: Record<string, string> = {
  added: "intake",
  approved: "agreed",
  merged: "delivered",
  done: "done",
  responded: "their turn",
  need_respond: "my turn",
  open: "open",
};
const label = (k: string) => LABEL[k] ?? k;
function legend(series: [string, string][]) {
  const l = el("span", "legend");
  for (const [k, c] of series) {
    const s = el("span");
    const sw = el("span", "sw");
    sw.style.background = `var(${c})`;
    s.append(sw, label(k));
    l.append(s);
  }
  return l;
}
function renderDash(rows: Card[]) {
  const data = aggregate(rows, state.unit);
  const p1 = el("div", "panel");
  const h1 = el("h2", null, "cumulative flow");
  h1.append(legend([...[...STAGES].reverse(), ["open", "--text"]]));
  p1.append(h1, flow(data));
  const p3 = el("div", "panel");
  const table = el("table");
  const hr = el("tr");
  for (const k of ["", "open", ...SERIES.map((s) => s[0])]) hr.append(el("th", null, label(k)));
  table.append(hr);
  for (const d of [...data].reverse()) {
    const tr = el("tr");
    for (const k of ["label", "open", ...SERIES.map((s) => s[0])] as const)
      tr.append(el("td", null, d[k]));
    table.append(tr);
  }
  p3.append(table);
  document.getElementById("dash")!.replaceChildren(p1, p3);
}

function syncAuthors(rows: Card[]) {
  const sel = document.getElementById("author") as HTMLSelectElement;
  const names = [...new Set(rows.map((r) => r.author).filter((a): a is string => !!a))].sort();
  if (sel.options.length - 1 === names.length) return;
  sel.replaceChildren(new Option("author", ""), ...names.map((n) => new Option(n, n)));
  sel.value = state.author;
}
const JST = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
const fmtJst = (ts: string | null) => (ts && !Number.isNaN(Date.parse(ts)) ? JST.format(new Date(ts)) : ts ?? "");
function renderLog() {
  const filtered = filterLogs(logs, state);
  const rows = state.group === "on" ? groupLogs(filtered) : filtered.map((e) => ({ ...e, count: 1 }));
  const table = el("table");
  const hr = el("tr");
  for (const k of ["level", "source", "count", "latest (JST)", "links", "message"]) hr.append(el("th", null, k));
  table.append(hr);
  for (const e of rows.slice(0, 500)) {
    const tr = el("tr", e.level);
    tr.append(el("td", "nowrap lv", e.level), el("td", "nowrap", e.source), el("td", "nowrap", e.count), el("td", "nowrap", fmtJst(e.ts)));
    const pr = el("td", "nowrap");
    for (const u of e.links.slice(0, 5)) {
      const a = el("a", null, linkLabel(u)) as HTMLAnchorElement;
      a.href = u;
      a.target = "_blank";
      a.rel = "noopener";
      a.style.color = "var(--blue)";
      a.style.display = "block";
      pr.append(a);
    }
    if (e.links.length > 5) pr.append(el("div", null, `+${e.links.length - 5}`));
    tr.append(pr, el("td", "msg", e.msg.length > 1200 ? e.msg.slice(0, 1200) + "…" : e.msg));
    table.append(tr);
  }
  const note = el("div", null, `${rows.length} rows (${filtered.length} / ${logs.length} entries)`);
  note.style.color = "var(--faint)";
  note.style.marginBottom = "8px";
  if (state.link) {
    const chip = el("button", null, `${linkLabel(state.link)} ×`);
    chip.style.marginLeft = "8px";
    chip.onclick = () => {
      state.link = "";
      render();
    };
    note.append(chip);
  }
  document.getElementById("log")!.replaceChildren(note, table);
}
function syncSources() {
  const sel = document.getElementById("source") as HTMLSelectElement;
  const names = [...new Set(logs.map((e) => e.source))].sort();
  if (sel.options.length - 1 === names.length) return;
  sel.replaceChildren(new Option("source", ""), ...names.map((n) => new Option(n, n)));
  sel.value = state.source;
}
interface Pending {
  url: string;
  repository: string;
  pr_number: number;
  title: string;
  reason: string;
  head: string;
  question: string;
  options: string[];
  asked_at: string;
  held: boolean;
}
let pending: Pending[] = [];
// null until the first successful load: an unloaded or failing API must not read as "nothing pending".
let decisionsError: string | null = "loading…";
const FIXED: Record<string, string> = { "Close PR": "danger", "Hold": "mute", "Retry": "mute" };
// Re-render rebuilds cards, so drafts and in-flight state live outside the DOM keyed by url@head.
const drafts = new Map<string, string>();
const sending = new Set<string>();
const keyOf = (p: Pending) => `${p.url}@${p.head}`;
async function answer(p: Pending, choice: string, custom = false) {
  const key = keyOf(p);
  if (sending.has(key)) return;
  if (!custom && choice === "Close PR" && !confirm(`Close ${p.repository}#${p.pr_number}?`)) return;
  sending.add(key);
  render();
  try {
    const res = await fetch("/api/decide", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: p.url, head: p.head, choice, custom }),
    });
    if (!res.ok) throw new Error(await res.text());
    drafts.delete(key);
  } catch (e) {
    alert(e instanceof Error ? e.message : String(e));
  } finally {
    sending.delete(key);
    render();
  }
  await refreshDecisions();
}
function renderDecide() {
  const root = document.getElementById("decide")!;
  const live = new Set(pending.map(keyOf));
  for (const k of drafts.keys()) if (!live.has(k)) drafts.delete(k);
  const active = document.activeElement as HTMLInputElement | null;
  const focusKey = active?.classList.contains("free") ? active.dataset.key : undefined;
  const caret = focusKey ? [active!.selectionStart, active!.selectionEnd] : null;
  if (!pending.length) return root.replaceChildren(el("div", "meta", decisionsError ?? "No pending decisions"));
  let refocus: HTMLInputElement | null = null;
  root.replaceChildren(
    ...pending.map((p) => {
      const key = keyOf(p);
      const busy = sending.has(key);
      const card = el("div", (p.held ? "q held" : "q") + (busy ? " busy" : ""));
      card.setAttribute("aria-busy", String(busy));
      if (p.url === side) card.classList.add("selected");
      card.onclick = (e) => {
        if (!(e.target as HTMLElement).closest("button, input, a")) openSide(p.url);
      };
      const meta = el("div", "meta");
      const a = el("a", null, p.pr_number ? `${p.repository.split("/").at(-1)}#${p.pr_number}` : p.repository) as HTMLAnchorElement;
      a.href = p.url;
      a.target = "_blank";
      a.rel = "noopener";
      meta.append(a, ` · ${p.reason} · ${fmtJst(p.asked_at)}${p.held ? " · held" : ""} · ${p.title}`);
      if (busy) meta.append(el("span", "tag run", "sending…"));
      const opts = el("div", "opts");
      for (const o of p.options) {
        const b = el("button", FIXED[o] ?? null, o) as HTMLButtonElement;
        b.disabled = busy;
        b.onclick = () => void answer(p, o);
        opts.append(b);
      }
      const free = el("input", "free") as HTMLInputElement;
      free.placeholder = "Other (Enter to send)";
      free.maxLength = 2000;
      free.dataset.key = key;
      free.value = drafts.get(key) ?? "";
      free.disabled = busy;
      free.oninput = () => drafts.set(key, free.value);
      free.onkeydown = (e) => {
        if (e.key === "Enter" && !e.isComposing && free.value.trim()) void answer(p, free.value, true);
      };
      if (key === focusKey && !busy) refocus = free;
      opts.append(free);
      card.append(meta, el("div", "ask", p.question), opts);
      return card;
    }),
  );
  if (refocus) {
    const r = refocus as HTMLInputElement;
    r.focus();
    if (caret) r.setSelectionRange(caret[0], caret[1]);
  }
}
async function refreshDecisions() {
  try {
    const res = await fetch("/api/decisions", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    pending = await res.json();
    decisionsError = null;
  } catch (e) {
    decisionsError = `Failed to load decisions: ${e instanceof Error ? e.message : String(e)}`;
  }
  render();
}
function render() {
  document.body.classList.toggle("dash", state.view === "dash");
  document.body.classList.toggle("log", state.view === "log");
  document.body.classList.toggle("decide", state.view === "decide");
  const open = pending.filter((p) => !p.held).length;
  const dbadge = document.getElementById("decidecount")!;
  dbadge.hidden = open === 0;
  dbadge.textContent = String(open);
  const n = countErrors(logs.filter((e) => inRange(e, state.range)));
  const badge = document.getElementById("errcount")!;
  badge.hidden = n === 0;
  badge.textContent = String(n);
  for (const id of ["view", "unit", "level", "group", "range"] as const)
    for (const b of document.getElementById(id)!.children as HTMLCollectionOf<HTMLElement>)
      b.classList.toggle("on", b.dataset.v === state[id]);
  for (const b of document.querySelectorAll<HTMLInputElement>("#kind input")) b.checked = kinds.has(b.value);
  const rows = last.filter((r) => kinds.has(r.kind ?? "review") && (!state.author || r.author === state.author));
  if (state.view === "dash") renderDash(rows);
  else if (state.view === "log") renderLog();
  else if (state.view === "decide") renderDecide();
  else renderBoard(rows);
  renderSide();
}
for (const id of ["view", "unit", "level", "group", "range"] as const)
  document.getElementById(id)!.onclick = (e) => {
    const v = (e.target as HTMLElement).closest<HTMLElement>("[data-v]")?.dataset.v;
    if (!v) return;
    if (id === "unit") state.unit = v as Unit;
    else if (id === "level") state.level = v as LevelFilter;
    else if (id === "group") state.group = v;
    else if (id === "range") state.range = v as Range;
    else {
      state.view = v;
      state.link = "";
    }
    if (id === "view") history.replaceState(null, "", state.view === "board" ? "#" : `#${state.view}`);
    render();
  };
document.getElementById("source")!.onchange = (e) => {
  state.source = (e.target as HTMLSelectElement).value;
  render();
};
document.getElementById("q")!.oninput = (e) => {
  state.q = (e.target as HTMLInputElement).value;
  render();
};
document.getElementById("kind")!.onchange = (e) => {
  const b = e.target as HTMLInputElement;
  if (b.checked) kinds.add(b.value);
  else kinds.delete(b.value);
  localStorage.setItem("kinds", JSON.stringify([...kinds]));
  render();
};
document.getElementById("author")!.onchange = (e) => {
  state.author = (e.target as HTMLSelectElement).value;
  render();
};
async function refresh() {
  try {
    const res = await fetch("/api/rows", { cache: "no-store" });
    if (res.ok) {
      last = await res.json();
      syncAuthors(last);
      render();
    }
  } catch {}
}
async function refreshLogs() {
  try {
    const res = await fetch("/api/logs", { cache: "no-store" });
    if (res.ok) {
      logs = ((await res.json()) as Parameters<typeof normalizeEntry>[0][]).map(normalizeEntry);
      syncSources();
      render();
    }
  } catch {}
}
let sync: { running: boolean; next_at: number | null } = { running: false, next_at: null };
// Connector URL rules key and label source links (skills/sources).
void fetch("/api/sources", { cache: "no-store" })
  .then((r) => (r.ok ? r.json() : []))
  .then((rules) => {
    setSources(rules);
    render();
  })
  .catch(() => {});
const events = new EventSource("/api/events");
events.addEventListener("sync", (e) => {
  sync = JSON.parse((e as MessageEvent).data);
  tickSync();
});
// Worker login expired: a banner until workers succeed again.
events.addEventListener("auth", (e) => {
  const a = JSON.parse((e as MessageEvent).data) as { expired_since: string | null; reason?: string };
  const b = document.getElementById("auth")!;
  b.hidden = !a.expired_since;
  b.textContent = a.expired_since ? `worker の Claude ログインが ${fmtJst(a.expired_since).slice(5, 16)} から切れています。worker の設定ディレクトリで /login してください。` : "";
});
events.onmessage = () => {
  if (side) void loadSummary(side);
  void refresh();
  void refreshLogs();
  void refreshDecisions();
};
setInterval(refreshLogs, 30_000);
// Answers and dispatches live outside the ledgers the event stream watches, so poll as well as listen.
void refreshDecisions();
setInterval(refreshDecisions, 30_000);

const syncButton = document.getElementById("sync") as HTMLButtonElement;
syncButton.onclick = () => {
  sync = { running: true, next_at: null };
  tickSync();
  void fetch("/api/sync", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
};
function tickSync() {
  const node = syncButton;
  node.disabled = sync.running;
  if (sync.running) node.textContent = "⟳ syncing";
  else if (sync.next_at === null) node.textContent = "";
  else node.textContent = `⟳ ${Math.max(0, Math.ceil((sync.next_at - Date.now()) / 1000))}s`;
}
setInterval(tickSync, 1_000);
