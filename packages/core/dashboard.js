// Graph IDs name trusted renderers. Layout data cannot supply code, URLs or permissions.
export const bundledPlugins = [
  {scope: 'ledger', graphs: [{id: 'ledger-flow', title: 'cumulative flow', renderer: 'cumulative', width: 'full'}]},
  {scope: 'tasks', graphs: [{
    id: 'task-counts', title: 'Task 件数',
    series: [
      {label: '流入（新規・再open）', color: '--blue', average: true, value: row =>
        row.created == null || row.reopened == null ? null : row.created + row.reopened},
      {label: '実close', color: '--green', average: true, value: row => row.closed},
    ],
  }]},
  {scope: 'tasks', graphs: [{id: 'task-age', title: 'Task年齢', renderer: 'boxplot'}]},
  ...['5h', '7d'].map(window => ({scope: 'quota', graphs: [{
    id: 'quota-' + window, optional: window === '5h', window, title: window === '5h' ? 'アカウント残量（5時間枠）' : 'Quota Weekly',
  }]})),
  {scope: 'tasks', columns: [{label: '初回P90（時間）', value: row => row.firstHours?.p90}]},
];

export function dashboardExtensions(scope, plugins = bundledPlugins) {
  const selected = plugins.filter(plugin => plugin.scope === scope);
  return {
    graphs: selected.flatMap(plugin => plugin.graphs ?? []),
    columns: selected.flatMap(plugin => plugin.columns ?? []),
  };
}

export function graphLayout(scopes, layout = [], plugins = bundledPlugins) {
  const available = new Map();
  for (const {scope, graphs = []} of plugins) {
    if (scopes.includes(scope)) for (const graph of graphs) available.set(graph.id, {...graph, scope});
  }
  const panels = [];
  for (const entry of Array.isArray(layout) ? layout : []) {
    const graph = available.get(entry?.id);
    if (!graph) continue;
    available.delete(entry.id);
    if (entry.hidden !== true) panels.push({...graph, width: ['full','half'].includes(entry.width) ? entry.width : graph.width ?? 'half'});
  }
  return panels.concat([...available.values()].filter(graph => !graph.optional).map(graph => ({width: 'half', ...graph})));
}

export function movingAverage(history, value, hourly) {
  const size = hourly ? 24 : 7;
  const interval = hourly ? 3600000 : 86400000;
  const averages = new Map();
  let sum = 0, count = 0;
  for (const [index, row] of history.entries()) {
    const sample = value(row);
    if (!Number.isFinite(sample) || index && row.start - history[index - 1].start !== interval) {
      sum = 0;
      count = 0;
    }
    if (!Number.isFinite(sample)) continue;
    sum += sample;
    if (++count > size) sum -= value(history[index - size]);
    if (count >= size) averages.set(row.start, sum / size);
  }
  return averages;
}

var S = [
    ['added', '--s1'],
    ['approved', '--s2'],
    ['merged', '--s3'],
    ['done', '--s4'],
  ],
  y = [
    ['done', '--s4'],
    ['merged', '--s3'],
    ['approved', '--s2'],
    ['added', '--s1'],
    ['responded', '--s5'],
    ['need_respond', '--s6'],
  ],
  U = { day: 30, week: 12 },
  x = e => e.completed_at || (e.status === 'closed' ? e.updated_at : null);
const instant = value => value ? +new Date(value) : NaN;
// Parse each card's timestamps once: every render compares every card with every period.
const cardTimes = card => ({
  added: instant(card.added_at), approved: instant(card.approved_at), merged: instant(card.merged_at), done: instant(x(card)),
  waiting: card.kind !== 'authored' ? 'added' : card.status === 'mine_changes_requested' ? 'need_respond' : 'responded',
});
const stageOf = (times, at) =>
  !(times.added < at) ? null : times.done < at ? 'done' : times.merged < at ? 'merged' : times.approved < at ? 'approved' : times.waiting;
const G = (card, at) => stageOf(cardTimes(card), +at);
function ledgerPeriods(unit, selectedDay) {
  const day = 86400000, hour = 3600000;
  const today = Date.parse(jstStamp(Date.now()).slice(0, 10) + 'T00:00:00+09:00');
  let last = today, step = day, count = U.day;
  if (unit === 'weekly') {
    last -= (new Date(today + 9 * hour).getUTCDay() + 6) % 7 * day;
    step = 7 * day;
    count = U.week;
  } else if (unit === 'hourly') {
    last = Date.parse(selectedDay + 'T00:00:00+09:00') + 23 * hour;
    step = hour;
    count = 24;
  }
  return Array.from({length: count}, (_, index) => {
    const start = new Date(last - (count - 1 - index) * step);
    const stamp = jstStamp(start);
    return {start, end: new Date(+start + step), label: unit === 'hourly' ? stamp.slice(11, 16) : stamp.slice(5, 10)};
  });
}
function ledgerMetrics(cards, periods) {
  const times = cards.filter(card => card.status !== 'delivery_abandoned').map(cardTimes);
  return periods.map(period => {
    const start = +period.start, end = +period.end;
    const row = {start: period.start, label: period.label, added: 0, approved: 0, merged: 0, done: 0, open: 0,
      stage: Object.fromEntries(y.map(([key]) => [key, 0]))};
    for (const card of times) {
      for (const [key] of S) if (card[key] >= start && card[key] < end) row[key]++;
      if (card.added < end && !(card.done < end)) row.open++;
      const stage = stageOf(card, end);
      if (stage) row.stage[stage]++;
    }
    return row;
  });
}
function R(e) {
  if (e <= 4) return 4;
  let n = 10 ** Math.floor(Math.log10(e));
  return (Math.ceil((e / n) * 2) / 2) * n;
}
const a = (e, n, t) => {
    let o = document.createElement(e);
    if (n) o.className = n;
    if (t != null) o.textContent = String(t);
    return o;
  },
  v = (e, n) => {
    let t = document.createElementNS('http://www.w3.org/2000/svg', e);
    for (let o in n) t.setAttribute(o, String(n[o]));
    return t;
  };
function ne(e, n, t) {
  let s = v('svg', { viewBox: `0 0 960 ${t}` }),
    l = g => t - 20 - (g / n) * (t - 20 - 8);
  for (let g = 0; g <= 4; g++) {
    let m = (n / 4) * g;
    s.append(v('line', { class: 'grid', x1: 32, x2: 960, y1: l(m), y2: l(m) }));
    let h = v('text', { x: 26, y: l(m) + 4, 'text-anchor': 'end' });
    (h.textContent = String(Math.round(m))), s.append(h);
  }
  let u = 928 / e.length,
    p = g => 32 + u * (g + 0.5),
    d = Math.ceil(e.length / 12);
  return (
    e.forEach((g, m) => {
      if (m % d) return;
      let h = v('text', { x: p(m), y: t - 4, 'text-anchor': 'middle' });
      (h.textContent = g.label), s.append(h);
    }),
    { svg: s, y: l, step: u, cx: p, L: 32, W: 960, H: t, B: 20 }
  );
}
function re(e) {
  let n = r => y.reduce((s, [l]) => s + r.stage[l], 0),
    t = ne(e, R(Math.max(1, ...e.map(n))), 260),
    o = e.map(r => {
      let s = 0;
      return y.map(([l]) => (s += r.stage[l]));
    });
  y.forEach(([, r], s) => {
    let l = e.map((p, d) => `${t.cx(d)},${t.y(o[d][s])}`),
      u = e.map((p, d) => `${t.cx(d)},${t.y(s ? o[d][s - 1] : 0)}`).reverse();
    t.svg.append(v('polygon', { points: [...l, ...u].join(' '), fill: `var(${r})`, 'fill-opacity': 0.85 }));
  }),
    t.svg.append(
      v('polyline', {
        points: e.map((r, s) => `${t.cx(s)},${t.y(r.open)}`).join(' '),
        fill: 'none',
        stroke: 'var(--text)',
        'stroke-width': 2,
        'stroke-dasharray': '4 3',
      }),
    );
  return t.svg;
}

let activeReading;
function installDashboardStyle() {
  if (document.getElementById('dashboard-interaction-style')) return;
  const style = a('style');
  style.id = 'dashboard-interaction-style';
  style.textContent = `
    #dash .dashboard-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px }
    .dashboard-grid > .full { grid-column:1/-1 }
    .dashboard-grid > * { min-width:0 }
    #dash-plugins:empty { display:none }
    @media(max-width:700px) { #dash .dashboard-grid { grid-template-columns:minmax(0,1fr) } }
    .dashboard-tooltip { position:absolute; inset:auto; z-index:4; pointer-events:none; box-sizing:border-box;
      width:max-content; max-width:min(19rem,100%); padding:.35rem .55rem; border:1px solid currentColor;
      border-radius:.35rem; color:var(--text); background:var(--panel,Canvas); font-size:.8rem; line-height:1.4 }
  `;
  document.head.append(style);
  document.addEventListener('keydown', event => { if (event.key === 'Escape') activeReading?.(); });
  document.addEventListener('pointerdown', event => {
    if (!event.target.closest('[data-graph-id] svg')) activeReading?.();
  });
}

function updatePeriods(select, date) {
  installDashboardStyle();
  let controls = select.closest('.dashboard-periods');
  if (!controls) {
    controls = a('div', 'seg dash-only dashboard-periods');
    controls.setAttribute('role', 'group');
    controls.setAttribute('aria-label', '集計単位');
    const grid = document.querySelector('#dash-charts, #graphs');
    grid.classList.add('dashboard-grid');
    document.getElementById('view').after(controls);
    for (const [value, label] of [['daily','day'], ['weekly','week']]) {
      const button = a('button', null, label);
      button.type = 'button';
      button.value = value;
      button.onclick = () => {
        select.value = value;
        select.dispatchEvent(new Event('change', {bubbles:true}));
      };
      controls.append(button);
    }
    select.hidden = true;
    controls.append(select, date);
  }
  for (const button of controls.querySelectorAll('button')) {
    const active = button.value === select.value;
    button.classList.toggle('on', active);
    button.setAttribute('aria-pressed', String(active));
  }
}

// The panel remains mounted when its SVG is redrawn, preserving keyboard focus.
function inspectChart(panel, dates, series, unit, left, right, positions) {
  const svg = panel.querySelector('svg');
  installDashboardStyle();
  const output = a('output', 'dashboard-tooltip');
  panel.style.position = 'relative';
  output.hidden = true;
  panel.append(output);
  panel.tabIndex = 0;
  let selected = -1;
  function clear() {
    selected = -1;
    if (activeReading === clear) activeReading = undefined;
    output.hidden = true;
    output.textContent = '';
  }
  function show(index, event) {
    if (activeReading !== clear) activeReading?.();
    activeReading = clear;
    selected = Math.max(0, Math.min(index, dates.length - 1));
    output.textContent = [dates[selected], ...series.map(([name, , values, , suffix = unit]) => {
      const value = values[selected];
      return name + ' ' + (Number.isFinite(value) ? Number(value.toFixed(2)) + suffix : typeof value === 'string' ? value : '未計測');
    })].join(' · ');
    output.hidden = false;
    const frame = panel.getBoundingClientRect();
    const plot = svg.getBoundingClientRect();
    const fraction = positions?.[selected] ?? (dates.length < 2 ? .5 : left + (right-left) * selected / (dates.length-1));
    const x = (event?.clientX ?? plot.left + fraction * plot.width) - frame.left;
    const y = (event?.clientY ?? plot.top + plot.height/2) - frame.top;
    const width = output.offsetWidth, height = output.offsetHeight;
    output.style.left = Math.max(0, Math.min(x + 10, panel.clientWidth - width)) + 'px';
    output.style.top = Math.max(0, y > height + 8 ? y - height - 8 : y + 8) + 'px';
  }
  function indexAt(event) {
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(svg.getScreenCTM().inverse());
    const width = svg.viewBox.baseVal.width || svg.clientWidth;
    if (positions) return positions.reduce((best, x, i) => Math.abs(x-point.x/width) < Math.abs(positions[best]-point.x/width) ? i : best, 0);
    if (dates.length === 1) return 0;
    return Math.round((point.x / width - left) / (right - left) * (dates.length - 1));
  }
  svg.onpointermove = event => { if (event.pointerType !== 'touch') show(indexAt(event), event); };
  svg.onpointerleave = event => { if (event.pointerType !== 'touch') clear(); };
  svg.onclick = event => show(indexAt(event), event);

  panel.onblur = clear;
  panel.onkeydown = event => {
    if (event.key === 'Escape') clear();
    else if (['ArrowRight','ArrowLeft','Home','End','Enter',' '].includes(event.key)) {
      event.preventDefault();
      show(event.key === 'End' ? dates.length - 1 : event.key === 'Home' ? 0 :
        selected + (event.key === 'ArrowLeft' ? -1 : 1));
    }
  };
}
function oe(e) {
  let n = a('span', 'legend');
  for (let [t, o] of e) {
    let i = a('span'),
      r = a('span', 'sw');
    (r.style.background = `var(${o})`), i.append(r, t), n.append(i);
  }
  return n;
}
function appendGraphs(area, graphs, rows, label, history, hourly) {
  if (!rows.length) return;
  for (const graph of graphs) {
    const series = graph.series.map(({label, color, value}) => [label, color, rows.map(value)]);
    for (const item of graph.series.filter(item => item.average)) {
      const averages = movingAverage(history, item.value, hourly);
      series.push([item.label + ' 平均', item.color,
        rows.map(row => averages.get(row.start)), true]);
    }
    const plot = ne(rows.map(row => ({label: label(row)})), R(Math.max(0, ...series.flatMap(([, , values]) => values.filter(Number.isFinite)))), 180);
    plot.svg.setAttribute('role', 'img');
    plot.svg.setAttribute('aria-label', graph.description ?? graph.title);
    const heading = a('h2', null, graph.title);
    const legend = a('span', 'legend');
    const keys = series.filter(([, , , average]) => !average);
    if (series.some(([, , , average]) => average)) keys.push(['平均', '--text', null, true]);
    for (const [name, color, , average] of keys) {
      const key = a('span', 'line-key');
      key.style.color = `var(${color})`;
      key.style.borderStyle = average ? 'dotted' : 'solid';
      const entry = a('span');
      entry.append(key, name);
      legend.append(entry);
    }
    heading.append(legend);
    for (const [, color, values, average] of series) {
      let previous;
      values.forEach((value, index) => {
        if (!Number.isFinite(value)) { previous = null; return; }
        const cx = plot.cx(index), cy = plot.y(value);
        if (previous) plot.svg.append(v('line', {x1: previous.cx, y1: previous.cy, x2: cx, y2: cy, stroke: `var(${color})`, 'stroke-width': 2, ...(average && {'stroke-dasharray':'2 4'})}));
        plot.svg.append(v('circle', {cx, cy, r: 2.5, fill: `var(${color})`}));
        previous = {cx, cy};
      });
    }
    area.append(heading, plot.svg);
    inspectChart(area, rows.map(row => jstStamp(row.start) + ' JST'), series, '件', plot.cx(0)/960, plot.cx(rows.length - 1)/960);

  }
}
var ie = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }),
  M = e => (e && !Number.isNaN(Date.parse(e)) ? ie.format(new Date(e)) : (e ?? ''));
const jstStamp = at => M(new Date(at).toISOString());
function drawGraphs(graphs, scope, rows, label, history = rows, hourly = false) {
  for (const graph of graphs.filter(item => item.scope === scope)) {
    const area = graph.panel;
    area.replaceChildren();
    if (graph.renderer === 'boxplot') {
      if (!rows.length) continue;
      const keys = [['min','最小'],['q1','Q1'],['median','中央値'],['q3','Q3'],['max','最大']];
      const plot = ne(rows.map(row => ({label:label(row)})), R(Math.max(1, ...rows.map(row => row.ageDays?.max ?? 0))), 180);
      plot.svg.setAttribute('role','img');
      plot.svg.setAttribute('aria-label','期末未完了 Task の年齢（日）。箱は第1〜第3四分位数、ひげは最小〜最大。');
      rows.forEach((row, i) => {
        const age = row.ageDays;
        if (!keys.every(([key]) => Number.isFinite(age?.[key]))) return;
        const x = plot.cx(i), w = Math.min(18, plot.step / 2);
        const line = (x1,y1,x2,y2) => plot.svg.append(v('line',{x1,y1,x2,y2,stroke:'currentColor'}));
        line(x,plot.y(age.min),x,plot.y(age.max));
        for (const value of [age.min, age.max]) line(x-w/2,plot.y(value),x+w/2,plot.y(value));
        plot.svg.append(v('rect',{x:x-w/2,y:plot.y(age.q3),width:w,height:plot.y(age.q1)-plot.y(age.q3),fill:'var(--blue)',stroke:'currentColor'}));
        line(x-w/2,plot.y(age.median),x+w/2,plot.y(age.median));
      });
      area.append(a('h2',null,graph.title + '（日）'),plot.svg);
      const series = keys.map(([key,name]) => [name,null,rows.map(row=>row.ageDays?.[key])]);
      series.unshift(['未完了',null,rows.map(row=>row.open),false,'件']);
      inspectChart(area,rows.map(row=>jstStamp(row.end ?? row.start) + ' JST'),series,'日',plot.cx(0)/960,plot.cx(rows.length-1)/960);
    } else if (graph.renderer === 'cumulative') {
      const heading = a('h2', null, graph.title);
      heading.append(oe([...[...y].reverse(), ['open', '--text']]));
      area.append(heading, re(rows));
      const series = [['open', '--text', rows.map(row => row.open)],
        ...y.map(([name, color]) => [name, color, rows.map(row => row.stage[name])])];
      inspectChart(area, rows.map(row => jstStamp(row.start).slice(0, 16)), series, '件',
        (32 + 464/rows.length)/960, (960 - 464/rows.length)/960);
    } else appendGraphs(area, [graph], rows, label, history, hourly);
  }
}

const metricValue = value => value == null ? '—' : value.toLocaleString('ja-JP', {maximumFractionDigits: 2});
export function renderDashboard({graphs, cards, loaded, data, failed, taskDate, taskUnit, tableArea, status, retry}) {
  updatePeriods(taskUnit, taskDate);
  tableArea.replaceChildren();
  for (const graph of graphs.filter(item => item.scope === 'tasks')) graph.panel.replaceChildren();
  const hourly = taskUnit.value === 'hourly', weekly = taskUnit.value === 'weekly';
  taskDate.hidden = !hourly;
  status.textContent = failed ? 'Task 集計を取得できません。再取得します。' : !data?.daily ? 'Task 未計測' : data.tasks === 0 ? '遷移履歴のある Task がまだありません（記録開始前の Task は集計対象外）' : '';
  status.hidden = !status.textContent;
  retry.hidden = !failed;
  const day = row => jstStamp(row.start).slice(0, 10);
  const dates = new Set((data?.daily ?? []).map(day));
  if (loaded || !dates.size) for (const period of ledgerPeriods('daily')) dates.add(day(period));
  const selected = taskDate.value;
  taskDate.replaceChildren(...[...dates].sort().reverse().map(date => new Option(date, date)));
  if (dates.has(selected)) taskDate.value = selected;
  const rows = weekly ? [] : hourly ? (data?.hourly ?? []).filter(row => day(row) === taskDate.value) : data?.daily ?? [];
  const ledger = loaded ? ledgerMetrics(cards, ledgerPeriods(taskUnit.value, taskDate.value).filter(period => +period.start <= Date.now())) : [];
  if (ledger.length) drawGraphs(graphs, 'ledger', ledger, row => row.label);
  const extensions = dashboardExtensions('tasks');
  drawGraphs(graphs, 'tasks', rows, row => hourly ? jstStamp(row.start).slice(11, 16) : day(row).slice(5), hourly ? data?.hourly : data?.daily, hourly);
  const table = a('table'), head = a('tr');
  const ledgerColumns = ['open', ...S.map(([key]) => key)].map(key => ({label:key, value:row => row[key]}))
    .concat(dashboardExtensions('ledger').columns);
  const issueLabels = ['新規','再open','実close','純増減','期末未完了','年齢中央値（日）','年齢P90（日）',
    '初回close件数','初回中央値（時間）',...extensions.columns.map(column => column.label)];
  const groups = a('tr');
  const period = a('th', null, '期間（JST）');
  period.rowSpan = 2;
  groups.append(period);
  for (const [name, labels] of [['台帳', ledgerColumns.map(column => column.label)], ...(weekly ? [] : [['全 Task', issueLabels]])]) {
    const group = a('th', null, name);
    group.colSpan = labels.length;
    groups.append(group);
    for (const label of labels) head.append(a('th', null, label));
  }
  table.createTHead().append(groups, head);
  const body = table.createTBody();
  const cardRows = new Map(ledger.map(row => [+row.start, row]));
  const issues = new Map(rows.map(row => [+row.start, row]));
  for (const start of [...new Set([...cardRows.keys(), ...issues.keys()])].sort((a,b) => b-a)) {
    const card = cardRows.get(start), row = issues.get(start), line = a('tr');
    line.append(a('td', null, hourly ? jstStamp(start).slice(11,16) : jstStamp(start).slice(0,10)));
    const values = ledgerColumns.map(column => card && column.value(card));
    if (!weekly) values.push(row?.created,row?.reopened,row?.closed,row?.net,row?.open,row?.ageDays?.median,row?.ageDays?.p90,
      row?.first,row?.firstHours?.median,...extensions.columns.map(column => row && column.value(row)));
    for (const value of values) line.append(a('td', null, metricValue(value)));
    body.append(line);
  }
  tableArea.append(table);
}

export {inspectChart, G as stageAt, ledgerMetrics};

export function mountDashboardNavigation(container) {
  const buttons = [['dash','dashboard'],['ledger','ledger'],['decide','decide']].map(([view,label]) => {
    const button = a('button', null, label);
    button.dataset.v = view;
    if (view === 'decide') {
      const badge = a('span', 'badge');
      badge.id = 'decidecount';
      badge.hidden = true;
      button.append(badge);
    }
    return button;
  });
  container.replaceChildren(...buttons);
}
