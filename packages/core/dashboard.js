// Graph IDs name trusted renderers. Layout data cannot supply code, URLs or permissions.
export const bundledPlugins = [
  {scope: 'ledger', graphs: [{id: 'ledger-flow', title: 'cumulative flow', renderer: 'cumulative', width: 'full'}]},
  {scope: 'issues', graphs: [{
    id: 'issue-counts', title: 'Issue 件数',
    series: [
      {label: '流入（新規・再open）', color: '--blue', average: true, value: row =>
        row.created == null || row.reopened == null ? null : row.created + row.reopened},
      {label: '実close', color: '--green', average: true, value: row => row.closed},
    ],
  }]},
  ...['5h', '7d'].map(window => ({scope: 'quota', graphs: [{
    id: 'quota-' + window, optional: window === '5h', window, title: window === '5h' ? 'アカウント残量（5時間枠）' : 'Quota Weekly',
  }]})),
  {scope: 'issues', columns: [{label: '初回P90（時間）', value: row => row.firstHours?.p90}]},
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
function G(e, n) {
  let t = o => !!o && new Date(o) < n;
  if (!t(e.added_at)) return null;
  return t(x(e))
    ? 'done'
    : t(e.merged_at)
      ? 'merged'
      : t(e.approved_at)
        ? 'approved'
        : e.kind !== 'authored'
          ? 'added'
          : e.status === 'mine_changes_requested'
            ? 'need_respond'
            : 'responded';
}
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
function ledgerMetrics(e, periods) {
  let o = e.filter(r => r.status !== 'delivery_abandoned'),
    i = (r, s) => !!r && new Date(r) >= s.start && new Date(r) < s.end;
  return periods.map(r => ({
    start: r.start, label: r.label,
    added: o.filter(s => i(s.added_at, r)).length,
    approved: o.filter(s => i(s.approved_at, r)).length,
    merged: o.filter(s => i(s.merged_at, r)).length,
    done: o.filter(s => i(x(s), r)).length,
    open: o.filter(s => s.added_at && new Date(s.added_at) < r.end && !(x(s) && new Date(x(s)) < r.end)).length,
    stage: Object.fromEntries(y.map(([s]) => [s, o.filter(l => G(l, r.end) === s).length])),
  }));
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

// The panel remains mounted when its SVG is redrawn, preserving keyboard focus.
function inspectChart(panel, dates, series, unit, left, right) {
  const svg = panel.querySelector('svg');
  const output = a('output', 'chart-reading');
  output.hidden = true;
  panel.append(output);
  panel.tabIndex = 0;
  let selected = -1;
  function clear() {
    selected = -1;
    output.hidden = true;
    output.textContent = '';
  }
  function show(index) {
    selected = Math.max(0, Math.min(index, dates.length - 1));
    output.textContent = [dates[selected], ...series.map(([name, , values]) => {
      const value = values[selected];
      return name + ' ' + (Number.isFinite(value) ? Number(value.toFixed(2)) + unit : '未計測');
    })].join(' · ');
    output.hidden = false;
  }
  function indexAt(event) {
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(svg.getScreenCTM().inverse());
    const width = svg.viewBox.baseVal.width || svg.clientWidth;
    if (dates.length === 1) return 0;
    return Math.round((point.x / width - left) / (right - left) * (dates.length - 1));
  }
  svg.onpointermove = event => { if (event.pointerType !== 'touch') show(indexAt(event)); };
  svg.onpointerleave = event => { if (event.pointerType !== 'touch') clear(); };
  svg.onclick = event => show(indexAt(event));
  output.onclick = clear;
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
    if (graph.renderer === 'cumulative') {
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
export function renderDashboard({graphs, cards, loaded, data, failed, issueDate, issueUnit, tableArea, status, retry}) {
  tableArea.replaceChildren();
  for (const graph of graphs.filter(item => item.scope === 'issues')) graph.panel.replaceChildren();
  const hourly = issueUnit.value === 'hourly', weekly = issueUnit.value === 'weekly';
  issueDate.hidden = !hourly;
  status.textContent = failed ? 'Issue 集計を取得できません。再取得します。' : data?.refreshFailed ? '更新失敗。前回の集計を表示しています。' : data?.complete === false ? '部分取得（' + data.covered + '/' + data.repositories + ' リポジトリ）' : data?.daily ? '' : 'Issue 未計測';
  status.hidden = !status.textContent;
  retry.hidden = !failed;
  const day = row => jstStamp(row.start).slice(0, 10);
  const dates = new Set((data?.daily ?? []).map(day));
  if (loaded || !dates.size) for (const period of ledgerPeriods('daily')) dates.add(day(period));
  const selected = issueDate.value;
  issueDate.replaceChildren(...[...dates].sort().reverse().map(date => new Option(date, date)));
  if (dates.has(selected)) issueDate.value = selected;
  const rows = weekly ? [] : hourly ? (data?.hourly ?? []).filter(row => day(row) === issueDate.value) : data?.daily ?? [];
  const ledger = loaded ? ledgerMetrics(cards, ledgerPeriods(issueUnit.value, issueDate.value).filter(period => +period.start <= Date.now())) : [];
  if (ledger.length) drawGraphs(graphs, 'ledger', ledger, row => row.label);
  const extensions = dashboardExtensions('issues');
  drawGraphs(graphs, 'issues', rows, row => hourly ? jstStamp(row.start).slice(11, 16) : day(row).slice(5), hourly ? data?.hourly : data?.daily, hourly);
  const table = a('table'), head = a('tr');
  const ledgerColumns = ['open', ...S.map(([key]) => key)].map(key => ({label:key, value:row => row[key]}))
    .concat(dashboardExtensions('ledger').columns);
  const issueLabels = ['新規','再open','実close','うち完了理由','純増減','期末未完了','年齢中央値（日）','年齢P90（日）',
    '初回close件数','初回中央値（時間）',...extensions.columns.map(column => column.label)];
  const groups = a('tr');
  const period = a('th', null, '期間（JST）');
  period.rowSpan = 2;
  groups.append(period);
  for (const [name, labels] of [['台帳', ledgerColumns.map(column => column.label)], ...(weekly ? [] : [['全 Issue', issueLabels]])]) {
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
    if (!weekly) values.push(row?.created,row?.reopened,row?.closed,row?.completed,row?.net,row?.open,row?.ageDays?.median,row?.ageDays?.p90,
      row?.first,row?.firstHours?.median,...extensions.columns.map(column => row && column.value(row)));
    for (const value of values) line.append(a('td', null, metricValue(value)));
    body.append(line);
  }
  tableArea.append(table);
}

export {inspectChart, G as stageAt, ledgerMetrics};

export function mountDashboardNavigation(container) {
  const buttons = [['ledger','ledger'],['dash','dashboard'],['decide','decide']].map(([view,label]) => {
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
