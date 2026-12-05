type Row = {time: number} & Record<string, number | string | null>;
type Series = {key: string; label: string; color: string};
const DAY = 86400000;
const pressure = ["normal", "warning", "critical"];
const stamp = (t: number) => new Date(t).toLocaleString("ja-JP", {timeZone: "Asia/Tokyo"});
function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}
function chart(title: string, rows: Row[], series: Series[], start: number, end: number, gap: number, mode: "percent"|"pressure"|"count") {
  const section = element("section");
  section.className = "panel metric";
  section.append(element("h2",title));
  const legend = element("div");
  for (const s of series) {
    const name = element("span", s.label);
    name.style.color = s.color;
    legend.append(name);
  }
  section.append(legend);
  const val = (r: Row, key: string) => {
    const v = r[key];
    return mode === "pressure" && pressure.includes(String(v)) ? pressure.indexOf(String(v)) : typeof v === "number" && Number.isFinite(v) ? v : null;
  };
  if (!rows.some(r => series.some(s => val(r,s.key) !== null))) {
    section.append(element("p","観測なし"));
    return section;
  }
  const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
  svg.setAttribute("viewBox","0 0 760 170");
  svg.setAttribute("tabindex","0");
  svg.setAttribute("aria-label",title + "。左右キーで観測値を選択");
  function draw(tag: string, attrs: Record<string,string|number>, label?: string) {
    const n = document.createElementNS(svg.namespaceURI, tag);
    for (const [k,v] of Object.entries(attrs)) n.setAttribute(k,String(v));
    if (label) n.textContent = label;
    svg.append(n);
    return n;
  }
  const max = mode === "pressure" ? 2 : mode === "percent" ? 100 : Math.max(2,...rows.flatMap(r => series.map(s => val(r,s.key) ?? 0)));
  const x = (t: number) => 63 + 680 * (t-start)/(end-start);
  const y = (v: number) => 135 - 117 * v/max;
  for (const v of [0,max/2,max]) {
    draw("line",{x1:63,x2:743,y1:y(v),y2:y(v),stroke:"var(--border)"});
    draw("text",{x:58,y:y(v)+4,"text-anchor":"end"},mode === "pressure" ? pressure[v] : String(v) + (mode === "percent" ? "%" : ""));
  }
  draw("text",{x:63,y:160},stamp(start));
  draw("text",{x:743,y:160,"text-anchor":"end"},stamp(end)+" JST");
  for (const s of series) {
    let prev: {t:number; v:number} | undefined;
    let d = "";
    for (const r of rows) {
      const v = val(r,s.key);
      if (v === null) { prev = undefined; continue; }
      if (prev && r.time-prev.t <= gap) d += mode === "pressure" ? " H"+x(r.time)+" V"+y(v) : " L"+x(r.time)+" "+y(v);
      else d += " M"+x(r.time)+" "+y(v);
      draw("circle",{cx:x(r.time),cy:y(v),r:2,fill:s.color});
      prev = {t:r.time,v};
    }
    draw("path",{d,stroke:s.color,fill:"none","stroke-width":2});
  }
  const cursor = draw("line",{y1:14,y2:136,stroke:"currentColor","stroke-dasharray":"3 3"});
  const readout = element("output");
  let index = rows.length-1;
  function select(i: number) {
    index = Math.max(0,Math.min(rows.length-1,i));
    const r = rows[index];
    for (const k of ["x1","x2"]) cursor.setAttribute(k,String(x(r.time)));
    readout.textContent = stamp(r.time)+" JST · "+series.map(s => s.label+" "+(val(r,s.key) === null ? "—" : String(r[s.key])+(mode === "percent" ? "%" : ""))).join(" · ");
  }
  function point(e: PointerEvent) {
    const pt = new DOMPoint(e.clientX,e.clientY).matrixTransform(svg.getScreenCTM()!.inverse());
    select(rows.reduce((best,r,i) => Math.abs(x(r.time)-pt.x)<Math.abs(x(rows[best].time)-pt.x) ? i : best,0));
  }
  svg.onpointermove = point;
  svg.onpointerdown = point;
  svg.onkeydown = e => {
    if (!["ArrowLeft","ArrowRight","Home","End"].includes(e.key)) return;
    e.preventDefault();
    select(e.key === "Home" ? 0 : e.key === "End" ? rows.length-1 : index+(e.key === "ArrowRight" ? 1 : -1));
  };
  select(index);
  section.append(svg,readout);
  return section;
}
const metric = (key: string,label: string,color: string): Series => ({key,label,color:"var(--"+color+")"});
export function dashboardPanels(enabled: Set<string>) {
  const root = document.getElementById("dash-plugins")!;
  const controller = new AbortController();
  const timers: number[] = [];
  function panel(ids: string[], path: () => string, draw: (rows: Row[],now: number) => HTMLElement[], hours?: HTMLSelectElement) {
    if (!ids.some(id => enabled.has(id))) return;
    const group = element("div"), content = element("div");
    if (hours) {
      const heading = element("h2", "Performance Monitoring");
      heading.id = "performance-monitoring";
      group.setAttribute("role", "region");
      group.setAttribute("aria-labelledby", heading.id);
      group.append(heading, hours);
    }
    group.append(content);
    root.append(group);
    let sequence = 0;
    async function refresh() {
      const n = ++sequence;
      try {
        const res = await fetch(path(),{signal:controller.signal, cache:"no-store"});
        if (!res.ok) throw new Error();
        const rows = await res.json();
        if (n === sequence && !controller.signal.aborted) content.replaceChildren(...draw(rows,Date.now()));
      } catch { if (!controller.signal.aborted && n === sequence) content.textContent = "取得失敗"; }
    }
    if (hours) hours.onchange = refresh;
    void refresh();
    timers.push(window.setInterval(refresh,300000));
  }
  const range = element("select");
  range.setAttribute("aria-label","ホスト監査の期間");
  for (const h of [1,6,24,168]) range.add(new Option(h+"時間",String(h)));
  range.value = "24";
  panel(["host-health"],()=>"/api/host-history?hours="+range.value,(rows,now) => {
    const start = now-Number(range.value)*3600000;
    return [chart("ホスト監査 · ディスク空き率",rows,[metric("disk","空き率","blue")],start,now,20*60000,"percent"),
      chart("ホスト監査 · メモリ圧力",rows,[metric("pressure","圧力","green")],start,now,20*60000,"pressure")];
  },range);
  panel(["issue-counts","issue-first-p90"],()=>"/api/issue-metrics",rows => {
    const panels: HTMLElement[] = [];
    const series = [metric("incoming","流入（新規・再open）","blue"),metric("closed","実close","green")];
    for (const key of ["incoming","closed"]) {
      rows.forEach((r,i) => {
        const window = rows.slice(Math.max(0,i-6),i+1);
        r[key+"Avg"] = window.length === 7 && window.every((v,j) => v.time === r.time-(6-j)*DAY && typeof v[key] === "number")
          ? Math.round(window.reduce((sum,v) => sum+Number(v[key]),0)/7*100)/100 : null;
      });
      series.push(metric(key+"Avg",key === "incoming" ? "流入7日平均" : "実close7日平均",key === "incoming" ? "accent" : "yellow"));
    }
    if (enabled.has("issue-counts")) panels.push(chart("Issue 件数 · ローカル追跡エスカレーション",rows,series,rows[0]?.time ?? 0,(rows.at(-1)?.time ?? 0)+DAY,DAY,"count"));
    const table = element("table"), header = table.createTHead().insertRow();
    const columns = [["time","日付（JST）"],["incoming","流入"],["closed","実close"]];
    if (enabled.has("issue-first-p90")) columns.push(["p90","初回close P90（時間）"]);
    for (const [,label] of columns) header.append(element("th",label));
    const body = table.createTBody();
    for (const row of [...rows].reverse()) {
      const tr = body.insertRow();
      for (const [key] of columns) tr.insertCell().textContent = key === "time" ? stamp(row.time).split(" ")[0] : typeof row[key] === "number" ? row[key].toLocaleString("ja-JP",{maximumFractionDigits:2}) : "—";
    }
    panels.push(table);
    return panels;
  });
  panel(["quota-7d","quota-5h"],()=>"/api/quota-history",(rows,now) => [["quota-7d","weekly","Quota Weekly"],["quota-5h","short","アカウント残量（5時間枠）"]].filter(([id]) => enabled.has(id)).map(([,key,title]) => chart(title,rows,[metric(key,"Codex 残量","blue")],now-30*DAY,now,20*60000,"percent")));
  return () => { controller.abort(); timers.forEach(clearInterval); root.replaceChildren(); };
}
