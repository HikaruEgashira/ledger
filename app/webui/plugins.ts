import {inspectChart} from "@hikae/ledger-core/dashboard";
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
function chart(title: string, rows: Row[], series: Series[], start: number, end: number, gap: number, mode: "percent"|"pressure"|"count"|"cores") {
  const section = element("section");
  section.className = "panel metric";
  section.append(element("h2",title));
  const unit = mode === "percent" || mode === "cores" ? "%" : "";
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
  rows = rows.filter(row=>row.time >= start && row.time <= end).sort((a,b)=>a.time-b.time);
  const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
  const height = mode === "cores" ? 260 : 170;
  if (mode === "cores") section.style.gridColumn = "1 / -1";
  svg.setAttribute("viewBox","0 0 760 "+height);
  svg.setAttribute("role","img");
  svg.setAttribute("aria-label",title + "。左右キーで観測値を選択");
  function draw(tag: string, attrs: Record<string,string|number>, label?: string) {
    const n = document.createElementNS(svg.namespaceURI, tag);
    for (const [k,v] of Object.entries(attrs)) n.setAttribute(k,String(v));
    if (label) n.textContent = label;
    svg.append(n);
    return n;
  }
  const peak = mode === "pressure" ? 2 : mode === "percent" ? 100 : Math.max(2,...rows.flatMap(r => series.map(s => (val(r,s.key) ?? 0)/(mode === "cores" ? 100 : 1))));
  const max = mode === "cores" ? Math.ceil(peak/2)*200 : peak;
  const x = (t: number) => 63 + 680 * (t-start)/(end-start);
  const y = (v: number) => height-35 - (height-53) * v/max;
  for (const v of mode === "cores" ? [0,max/4,max/2,max*3/4,max] : [0,max/2,max]) {
    draw("line",{x1:63,x2:743,y1:y(v),y2:y(v),stroke:"var(--border)"});
    draw("text",{x:58,y:y(v)+4,"text-anchor":"end"},mode === "pressure" ? pressure[v] : String(v) + unit);
  }
  const ticks = end-start === DAY ? 4 : 2;
  for (let i=0; i<=ticks; i++) {
    const time = start + (end-start)*i/ticks;
    const label = end-start === DAY ? new Date(time).toLocaleTimeString("ja-JP",{timeZone:"Asia/Tokyo",hour:"2-digit",minute:"2-digit"}) : stamp(time).split(" ")[0];
    draw("text",{x:x(time),y:height-10,"text-anchor":i===0?"start":i===ticks?"end":"middle"},label + (i===ticks?" JST":""));
  }
  for (const s of series) {
    let prev: {t:number; v:number} | undefined, missed = false;
    let d = "", bridge = "";
    for (const r of rows) {
      const v = val(r,s.key);
      if (v === null) { if (mode !== "cores") prev = undefined; else if (prev) missed = true; continue; }
      if (prev && !missed && r.time-prev.t <= gap) d += mode === "pressure" ? " H"+x(r.time)+" V"+y(v) : " L"+x(r.time)+" "+y(v);
      else {
        if (prev && mode === "cores") bridge += " M"+x(prev.t)+" "+y(prev.v)+" L"+x(r.time)+" "+y(v);
        d += " M"+x(r.time)+" "+y(v);
      }
      if (mode !== "cores") draw("circle",{cx:x(r.time),cy:y(v),r:2,fill:s.color});
      prev = {t:r.time,v};
      missed = false;
    }
    if (bridge) draw("path",{d:bridge,stroke:s.color,fill:"none","stroke-width":.75,"stroke-dasharray":"3 3",opacity:.5});
    if (d) draw("path",{d,"stroke-linejoin":"round",stroke:s.color,fill:"none","stroke-width":mode === "cores" ? 1.25 : 2});
  }
  section.append(svg);
  if (rows.some(row=>series.some(s=>val(row,s.key)!==null))) {
    inspectChart(section,rows.map(row=>stamp(row.time)+" JST"),series.map(s=>[s.label,s.color,rows.map(row=>val(row,s.key)===null?null:row[s.key])]),
      unit,63/760,743/760,rows.map(row=>x(row.time)/760));
  } else section.append(element("p","観測なし"));
  return section;
}
const metric = (key: string,label: string,color: string): Series => ({key,label,color:"var(--"+color+")"});
export function dashboardPanels(enabled: Set<string>) {
  const root = document.getElementById("dash-plugins")!;
  const controller = new AbortController();
  const timers: number[] = [];
  function panel(ids: string[], path: () => string, draw: (rows: Row[],now: number) => HTMLElement[], performance = false) {
    if (!ids.some(id => enabled.has(id))) return;
    const content = element("div");
    content.className = "dashboard-grid";
    root.append(content);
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

    void refresh();
    timers.push(window.setInterval(refresh,performance ? 60000 : 300000));
  }
  const colors = new Map<string,string>();
  panel(["host-disk","host-memory","host-cpu","host-loadavg","host-top"],()=>"/api/host-history?hours=24",(data,now) => {
    const {rows,top} = data as unknown as {rows: Row[]; top: {time: number; name: string; pct: number}[]};
    const start = now-DAY;
    const names = [...new Set(top.map(p => p.name))];
    for (const name of colors.keys()) if (!names.includes(name)) colors.delete(name);
    for (const name of names) if (!colors.has(name)) colors.set(name,["s1","s2","s3","s4","s5"].find(c => ![...colors.values()].includes(c))!);
    const byTime = new Map(rows.map(r => [r.time,{time:r.time} as Row]));
    for (const p of top) {
      const row = byTime.get(p.time);
      if (row) row["p"+names.indexOf(p.name)] = p.pct;
    }
    const has = (key: string) => rows.some(r => r.time >= start && r[key] !== null && r[key] !== undefined);
    const charts: [string, string, () => HTMLElement][] = [
      ["host-disk","disk",() => chart("Performance Monitoring · ディスク空き率",rows,[metric("disk","空き率","blue")],start,now,20*60000,"percent")],
      ["host-memory","pressure",() => chart("Performance Monitoring · メモリ圧力",rows,[metric("pressure","圧力","green")],start,now,20*60000,"pressure")],
      ["host-cpu","cpu",() => chart("Performance Monitoring · CPU 使用率",rows,[metric("cpu","全コア平均","blue"),metric("limit","熱による速度上限","green")],start,now,20*60000,"percent")],
      ["host-loadavg","load",() => chart("Performance Monitoring · Load average (1分)",rows,[metric("load","load1","blue"),metric("cores","コア数","green")],start,now,20*60000,"count")],
    ];
    const out = charts.filter(([id,key]) => enabled.has(id) && has(key)).map(([,,make]) => make());
    if (enabled.has("host-top") && top.length) out.push(chart("Performance Monitoring · CPU 上位プロセス（1コア = 100%）",[...byTime.values()],
      names.map((name,i) => metric("p"+i,name,colors.get(name)!)),start,now,20*60000,"cores"));
    return out;
  },true);
  panel(["quota-7d","quota-5h"],()=>"/api/quota-history",(rows,now) => [["quota-7d","weekly","Quota Weekly"],["quota-5h","short","アカウント残量（5時間枠）"]].filter(([id]) => enabled.has(id)).map(([,key,title]) => chart(title,rows,[metric(key,"Codex 残量","blue")],now-30*DAY,now,20*60000,"percent")));
  return () => { controller.abort(); timers.forEach(clearInterval); root.replaceChildren(); };
}
