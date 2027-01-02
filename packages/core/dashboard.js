import {select, scaleBand, scaleLinear, axisLeft, axisBottom, range, max, line, area, stack, curveStepAfter, curveLinear, pointer, bisectCenter} from 'd3';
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
  };
// Every view uses the same scales and D3 axes. The server may supply a detached document.
function plotFrame(doc, height, x, y, xTicks, yTicks, xLabel, yLabel, title) {
  const root = select(doc.createElementNS('http://www.w3.org/2000/svg', 'svg'))
    .attr('viewBox', '0 0 960 ' + height).attr('role','img').attr('aria-label',title);
  const [left,right] = x.range();
  const baseline = y.range()[0];
  const vertical = root.append('g').attr('transform','translate(' + left + ',0)')
    .call(axisLeft(y).tickValues(yTicks).tickFormat(yLabel).tickSize(left-right).tickPadding(8));
  vertical.selectAll('line').attr('class','grid');
  const horizontal = root.append('g').attr('transform','translate(0,' + baseline + ')')
    .call(axisBottom(x).tickValues(xTicks).tickFormat(xLabel).tickSize(0).tickPadding(8));
  horizontal.selectAll('text').attr('text-anchor', d => x(d) > 900 ? 'end' : x(d) < 60 ? 'start' : 'middle');
  root.selectAll('.domain').remove();
  return root;
}
function periodPlot(rows, maximum, height) {
  const x = scaleBand().domain(range(rows.length)).range([32,960]);
  const y = scaleLinear().domain([0,maximum]).range([height-24,8]);
  const ticks = range(0,rows.length,Math.ceil(rows.length/12));
  const root = plotFrame(document,height,x,y,ticks,y.ticks(4),i => rows[i].label,String,'台帳');
  return {root,svg:root.node(),y,step:x.bandwidth(),cx:i => x(i) + x.bandwidth()/2};
}
function cumulative(rows) {
  const layers = stack().keys(y.map(([name]) => name)).value((row,name) => row.stage[name])(rows);
  const plot = periodPlot(rows,R(Math.max(1,max(layers.at(-1), d => d[1]),max(rows,d => d.open))),260);
  const shape = area().x((_,i) => plot.cx(i)).y0(d => plot.y(d[0])).y1(d => plot.y(d[1]));
  plot.root.selectAll('path.layer').data(layers).join('path').attr('class','layer')
    .attr('fill',(_,i) => 'var(' + y[i][1] + ')').attr('stroke','var(--panel)').attr('d',shape);
  plot.root.append('path').datum(rows).attr('fill','none').attr('stroke','var(--text)')
    .attr('stroke-width',2).attr('stroke-dasharray','4 3').attr('d',line().x((_,i) => plot.cx(i)).y(d => plot.y(d.open)));
  return plot.svg;
}
const dash = ['none','6 3','2 3','8 3 2 3','12 4','4 2 2 2'];
function drawLines(root, series, x, y, times, gap, stepped = false) {
  const groups = root.selectAll('g.series').data(series).join('g').attr('class','series')
    .attr('color',s => s.color);
  groups.each(function(s, index) {
    const group = select(this);
    const points = s.values.map((value,i) => ({value,i}));
    const data = points.flatMap((p,i) => i && times[i]-times[i-1] > gap ? [null,p] : [p]);
    const curve = line().defined(p => Number.isFinite(p?.value)).x(p => x(times[p.i]))
      .y(p => y(p.value)).curve(stepped ? curveStepAfter : curveLinear);
    group.append('path').datum(data).attr('d',curve).attr('stroke','currentColor').attr('fill','none')
      .attr('stroke-width',2).attr('stroke-dasharray',s.average ? '2 4' : dash[index % dash.length]);
    const marks = group.selectAll('circle').data(points.filter(p => Number.isFinite(p.value))).join('circle')
      .attr('cx',p => x(times[p.i])).attr('cy',p => y(p.value)).attr('r',s.radius ?? 2.5).attr('fill','currentColor');
    if (s.titles) marks.append('title').text(p => s.titles[p.i]);
  });
}
export function seriesChart({doc = document, title, times, start, end, maximum, series, xTicks, xLabel,
  yTicks, yLabel = String, gap = Infinity, stepped = false, height = 200}) {
  const x = scaleLinear().domain([start,end]).range([134.4,921.6]);
  const y = scaleLinear().domain([0,maximum]).range([height-28,12]);
  const root = plotFrame(doc,height,x,y,xTicks,yTicks ?? y.ticks(4),xLabel,yLabel,title);
  root.append('title').text(title);
  drawLines(root,series,x,y,times,gap,stepped);
  return root.node();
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
    const width = svg.viewBox.baseVal.width || svg.clientWidth;
    const fraction = pointer(event, svg)[0] / width;
    return positions ? bisectCenter(positions, fraction) :
      Math.round(scaleLinear().domain([left,right]).range([0,dates.length-1])(fraction));
  }
  select(svg).on('pointermove', event => { if (event.pointerType !== 'touch') show(indexAt(event), event); })
    .on('pointerleave', event => { if (event.pointerType !== 'touch') clear(); })
    .on('click', event => show(indexAt(event), event));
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
    const plot = periodPlot(rows.map(row => ({label: label(row)})), R(Math.max(0, ...series.flatMap(([, , values]) => values.filter(Number.isFinite)))), 180);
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
    drawLines(plot.root,series.map(([,color,values,average]) => ({color:'var(' + color + ')',values,average})),
      plot.cx,plot.y,range(rows.length),Infinity);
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
      const plot = periodPlot(rows.map(row => ({label:label(row)})), R(Math.max(1, ...rows.map(row => row.ageDays?.max ?? 0))), 180);
      plot.svg.setAttribute('role','img');
      plot.svg.setAttribute('aria-label','期末未完了 Task の年齢（日）。箱は第1〜第3四分位数、ひげは最小〜最大。');
      const width = Math.min(18, plot.step/2);
      const boxes = plot.root.selectAll('g.box').data(rows.map((row,i) => ({...row.ageDays,i}))
        .filter(age => keys.every(([key]) => Number.isFinite(age[key])))).join('g').attr('class','box')
        .attr('transform', d => 'translate(' + plot.cx(d.i) + ',0)').attr('stroke','currentColor');
      boxes.append('line').attr('y1',d => plot.y(d.min)).attr('y2',d => plot.y(d.max));
      boxes.append('rect').attr('x',-width/2).attr('width',width).attr('y',d => plot.y(d.q3))
        .attr('height',d => plot.y(d.q1)-plot.y(d.q3)).attr('fill','var(--card-hover)');
      for (const key of ['min','median','max']) boxes.append('line').attr('x1',-width/2).attr('x2',width/2)
        .attr('y1',d => plot.y(d[key])).attr('y2',d => plot.y(d[key]));
      area.append(a('h2',null,graph.title + '（日）'),plot.svg);
      const series = keys.map(([key,name]) => [name,null,rows.map(row=>row.ageDays?.[key])]);
      series.unshift(['未完了',null,rows.map(row=>row.open),false,'件']);
      inspectChart(area,rows.map(row=>jstStamp(row.end ?? row.start) + ' JST'),series,'日',plot.cx(0)/960,plot.cx(rows.length-1)/960);
    } else if (graph.renderer === 'cumulative') {
      const heading = a('h2', null, graph.title);
      heading.append(oe([...[...y].reverse(), ['open', '--text']]));
      area.append(heading, cumulative(rows));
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

const ledgerStyles = `
.q {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 12px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.q .opts .free {
  width: 16em;
  background: var(--panel);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 4px 12px;
  font: inherit;
}
.q .opts .free:focus {
  outline: none;
  border-color: var(--accent);
}
.q.held {
  opacity: 0.55;
}
.q .meta {
  color: var(--faint);
  font-size: 12px;
}
.q .meta a {
  color: var(--blue);
}
.q .ask {
  font-size: 14px;
  white-space: pre-wrap;
}
.q .summary {
  font-size: 13px;
  color: var(--muted, inherit);
  white-space: pre-wrap;
}
.q .opts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
[data-plugin] button,
.load-failure button,
.q .opts button {
  background: var(--panel);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 4px 12px;
  font: inherit;
  cursor: pointer;
}
.q .opts button:hover {
  border-color: var(--accent);
}
.q .opts button.danger {
  color: var(--red);
}
.q .opts button.mute {
  color: var(--muted);
}
input[type="search"] {
  background: var(--panel);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 8px;
  font: inherit;
  padding: 4px 8px;
  width: 240px;
}
.badge {
  background: var(--red);
  color: var(--bg);
  border-radius: 8px;
  padding: 0 5px;
  margin-left: 4px;
  font-size: 11px;
  font-weight: 600;
}
* {
  box-sizing: border-box;
  margin: 0;
}
body {
  background: var(--bg);
  color: var(--text);
  font:
    13px/1.4 "Inter",
    -apple-system,
    BlinkMacSystemFont,
    "Segoe UI",
    sans-serif;
  -webkit-font-smoothing: antialiased;
  height: 100vh;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
nav {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 12px 0;
}
.seg {
  display: flex;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 2px;
}
.seg button {
  background: none;
  border: 0;
  color: var(--muted);
  font: inherit;
  padding: 3px 10px;
  border-radius: 4px;
  cursor: pointer;
}
.seg button.on {
  background: var(--card-hover);
  color: var(--text);
}
select {
  background: var(--panel);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 8px;
  font: inherit;
  padding: 4px 8px;
}
.avatar {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--border);
  flex: none;
}
#board {
  display: flex;
  gap: 8px;
  padding: 12px;
  flex: 1;
  min-height: 0;
  overflow-x: auto;
}
.col {
  flex: 0 0 300px;
  display: flex;
  flex-direction: column;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 8px;
  min-height: 0;
}
.col.empty,
.col.collapsed {
  flex-basis: 44px;
}
.col.empty .cards,
.col.collapsed .cards {
  display: none;
}
.col.collapsed header {
  cursor: pointer;
}
.col.empty header,
.col.collapsed header {
  writing-mode: vertical-rl;
  padding: 12px 0;
  align-items: center;
}
.col header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px;
  color: var(--muted);
  font-weight: 500;
  cursor: pointer;
}
.col header .count {
  color: var(--faint);
}
.dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  border: 2px solid currentColor;
  flex: none;
}
.cards {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 0 6px 6px;
  overflow-y: auto;
}
.cards .more {
  flex: none;
  background: none;
  color: var(--muted);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
  font: inherit;
  cursor: pointer;
}
.cards .more:hover, .cards .more:focus-visible { border-color: var(--accent); }
.decision-row { min-width: 0; flex: none; }
.decision-row .q { margin-top: 8px; padding: 8px 8px; overflow-wrap: anywhere; }
.decision-row .q .opts .free { width: 100%; min-width: 0; }
.card {
  display: block;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 12px;
  color: inherit;
  text-decoration: none;
  transition: background 0.1s;
}
.card:hover {
  background: var(--card-hover);
  border-color: var(--border);
}
.card .meta {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--faint);
  font-size: 12px;
  margin-bottom: 4px;
}
.card .meta .ref {
  flex: 1;
}
.card .title {
  color: var(--text);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
/* Nothing else shows the text of a card without a link, so its title is not clamped. */
.card.nolink .title {
  display: block;
  overflow-wrap: anywhere;
}
.card .tags {
  display: flex;
  gap: 4px;
  margin-top: 8px;
}
.tag {
  font-size: 11px;
  color: var(--muted);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 0 6px;
}
.tag.run {
  color: var(--blue);
  border-color: var(--border);
}
.tag.err {
  color: var(--red);
  border-color: var(--border);
}
@media (max-width: 640px) {
  #view {
    max-width: 100%;
    flex-wrap: wrap;
  }
  nav {
    flex-wrap: wrap;
  }
  #board {
    flex-direction: column;
    overflow-x: hidden;
    overflow-y: auto;
  }
  .col,
  .col.empty,
  .col.collapsed {
    flex: none;
  }
  .col.empty header,
  .col.collapsed header {
    writing-mode: horizontal-tb;
    padding: 12px;
  }
  .col:not(.empty) {
    order: -1;
  }
  .cards {
    overflow-y: visible;
  }
}
.card { cursor: pointer; }
.card a.ref { color: inherit; width: fit-content; flex: none; margin-right: auto; }
.card button.title {
  width: 100%; background: none; border: none; font: inherit; text-align: left;
  padding: 0; cursor: pointer; overflow-wrap: anywhere;
}
.card .tags { flex-wrap: wrap; overflow-wrap: anywhere; }
.side-prog {
  display: flex;
  justify-content: space-between;
}
.side-prog b {
  color: var(--blue);
}
.side-bar {
  height: 6px;
  border-radius: 3px;
  background: var(--card);
  overflow: hidden;
}
.side-bar span {
  display: block;
  height: 100%;
  background: var(--blue);
}
.side-steps,
.side-feed {
  list-style: none;
  margin: 0;
  padding: 0;
}
.side-steps li {
  position: relative;
  padding: 4px 0 4px 22px;
}
.side-steps li::before {
  content: "";
  position: absolute;
  left: 2px;
  top: 8px;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  border: 2px solid var(--faint);
  box-sizing: border-box;
}
.side-steps li:not(:last-child)::after {
  content: "";
  position: absolute;
  left: 6px;
  top: 20px;
  bottom: -6px;
  width: 2px;
  background: var(--border);
}
.side-steps li.done::before {
  background: var(--green);
  border-color: var(--green);
}
.side-steps li.current::before {
  background: var(--blue);
  border-color: var(--blue);
}
.side-steps li.blocked::before {
  background: var(--red);
  border-color: var(--red);
}
.side-steps li.pending {
  color: var(--faint);
}
:root {
  color-scheme: light dark;
  --bg: #fcfcfc; --panel: #fff; --card: #fcfcfc; --card-hover: #ededed;
  --border: #e2e2e2; --text: #1a1a1a; --muted: #595959; --faint: #6b6b6b;
  --accent: #1f1f1f; --gray: #8f8f8f;
  --s1: #1f1f1f; --s2: #6b6b6b; --s3: #474747; --s4: #858585; --s5: #363636; --s6: #595959;
  --blue: var(--s1); --yellow: var(--s2); --green: var(--s3); --red: var(--accent);
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0f0f0f; --panel: #161616; --card: #202020; --card-hover: #262626;
    --border: #262626; --text: #ededed; --muted: #bdbdbd; --faint: #8f8f8f;
    --accent: #e5e5e5; --gray: #8f8f8f;
    --s1: #ededed; --s2: #929292; --s3: #bdbdbd; --s4: #a6a6a6; --s5: #d6d6d6; --s6: #afafaf;
  }
}
body { font-family: Geist, system-ui, -apple-system, "Hiragino Sans", "Noto Sans JP", "Yu Gothic UI", sans-serif; }
:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }
.seg button.on { background: var(--accent); color: var(--bg); }
.seg button.on .badge { background: var(--bg); color: var(--accent); }
.card .tags:empty { display: none; }
.card .tag { max-width: 100%; overflow-wrap: anywhere; }
.card.running, .card.issue, .card.mine { border: 1px solid var(--gray); }
.tag.err, .tag.warn, .tag.run { font-weight: 600; border-color: var(--gray); }
.panel, .col { border-radius: 12px; }
#network {
  position: fixed; right: max(16px, env(safe-area-inset-right)); bottom: max(16px, env(safe-area-inset-bottom));
  z-index: 10; pointer-events: none; width: 22px; height: 22px;
  border: 2px solid var(--border); border-top-color: var(--accent); border-radius: 50%;
  animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { #network { animation: none; } }
.side-steps .blocked { font-weight: 600; }
.side-steps .blocked::before { border-radius: 0; }
.side-steps .current { font-weight: 600; }
.side-steps li.current::before { outline: 1px solid var(--accent); outline-offset: 2px; }
.side-steps li.done::before { content: "✓"; border: none; background: none; top: 4px; }
.side-prog { margin: 12px 0 4px; }
#side h3 { margin: 16px 0 8px; }
#side .meta { margin: 8px 0; }
#side .side-title { line-height: 1.5; }
`;

// Install shared styles once, including on pages that mount the board after the dashboard.
export function mountLedger(container) {
  if (!document.getElementById('ledger-styles')) {
    const style = a('style', null, ledgerStyles);
    style.id = 'ledger-styles';
    document.head.append(style);
  }
  mountDashboardNavigation(container);
  container.querySelector('[data-v="ledger"]').append(container.querySelector('#decidecount'));
  container.querySelector('[data-v="decide"]').remove();
  if (!document.getElementById('network')) {
    const activity = a('div');
    activity.id = 'network';
    activity.hidden = true;
    activity.setAttribute('role','status');
    activity.setAttribute('aria-label','通信中');
    document.body.append(activity);
  }
}

// Consume finite API responses through the last byte. Keep EventSource outside this counter.
let transfers = 0;
export async function ledgerRequest(url, init = {}) {
  const indicator = document.getElementById('network');
  transfers++;
  if (indicator) indicator.hidden = false;
  try {
    const response = await fetch(url, init);
    const body = await response.text();
    return {ok:response.ok, status:response.status, headers:response.headers, redirected:response.redirected,
      text:async () => body, json:async () => JSON.parse(body)};
  } finally {
    transfers--;
    if (indicator) indicator.hidden = transfers === 0;
  }
}

const jst = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }),
  formatJst = e => (e && !Number.isNaN(Date.parse(e)) ? jst.format(new Date(e)) : (e ?? ''));
export function boardStatus(row) {
  if (row.production_action || row.decisionCard) return 'human_required';
  if (row.status === 'delivery_abandoned') return row.status;
  if (row.queue?.state === 'running') return 'in_progress';
  return row.status === 'queued' && row.queue?.state === 'waiting' ? 'in_queue' : row.status;
}
const elapsed = e => {
    if (!e) return '';
    let m = Math.max(0, Math.round((Date.now() - Date.parse(e)) / 60000));
    return m < 60 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
  };
function queueTag(e) {
  let n = e.queue;
  if (!n) return null;
  if (n.state === 'running') return a('span', 'tag run', `running ${elapsed(n.started_at)} · ${n.attempts}/3`);
  if (n.state === 'done') return a('span', 'tag', 'reviewed · waiting for PR change');
  if (n.state === 'exhausted') return a('span', 'tag err', `retry exhausted ${n.attempts}/3`);
  if (n.attempts > 0 && n.next_at)
    return a('span', 'tag warn', `retry ${n.attempts}/3 @ ${formatJst(n.next_at).slice(11, 16)}`);
  return a('span', 'tag', 'waiting');
}
function progress(row) {
  if (row.kind === 'authored') return [['作成', 'レビュー待ち', '対応', 'マージ'],
    row.merged_at ? 4 : ({mine_review_requested:1, mine_changes_requested:2, mine_ready_to_merge:3, closed:4}[row.status] ?? 1)];
  if (row.kind === 'issue' || row.kind === 'mail') return [['受付', '作業', '完了'],
    row.completed_at || ['closed', 'completed'].includes(row.status) ? 3 :
      row.status === 'verifying' ? 2 : row.started_at || row.status === 'in_progress' ? 1 : 0];
  return [['レビュー', '承認', 'マージ', 'リリース', '監視'], {
    ready_to_approve:1, approval_pending_verification:1, approved:2, merged_waiting_release:3, release_in_progress:3,
    delivery_abandoned:3, post_release_monitoring:4, recovering:4, recovered_monitoring:4, completed:5, closed:5,
  }[row.status] ?? 0];
}

export function ledgerPlan(row) {
  const [labels, at] = progress(row);
  const blocked = ['changes_requested','escalation','human_required','blocked','error','recovering','delivery_abandoned'].includes(boardStatus(row));
  const steps = labels.map((label, i) => ({label, state:i < at ? 'done' : i > at ? 'pending' : blocked ? 'blocked' : 'current'}));
  return {steps, progress:Math.round(100 * at / labels.length)};
}
export function progressPanel(row) {
  const plan = ledgerPlan(row);
  const caption = a('div','side-prog');
  caption.append(a('span', null, '進捗'), a('b', null, plan.progress + '%'));
  const bar = a('div','side-bar');
  bar.setAttribute('role','progressbar');
  bar.setAttribute('aria-label','進捗');
  bar.setAttribute('aria-valuenow', String(plan.progress));
  const fill = a('span');
  fill.style.width = plan.progress + '%';
  bar.append(fill);
  const steps = a('ol', 'side-steps');
  for (const step of plan.steps) {
    const li = a('li',step.state,step.label);
    if (step.state === 'current' || step.state === 'blocked') li.setAttribute('aria-current','step');
    steps.append(li);
  }
  return [caption, bar, steps];
}

export function createLedgerBoard(board, {avatar, openSide, decisionForm, appendHeld, hasHeld, issues = false, selected, modal = false}) {
  const columns = [
      ['human_required', '--red'],
      ['triage', '--gray'],
      ['queued', '--gray'],
      ['in_queue', '--gray'],
      ['in_progress', '--blue'],
      ['reviewing', '--yellow'],
      ['waiting_ci', '--yellow'],
      ['changes_requested', '--red'],
      ['ready_to_approve', '--blue'],
      ['approval_pending_verification', '--blue'],
      ['approved', '--green'],
      ['backlog', '--gray'],
      ['verifying', '--accent'],
      ['error', '--red'],
      ['merged_waiting_release', '--accent'],
      ['release_in_progress', '--accent'],
      ['post_release_monitoring', '--accent'],
      ['recovering', '--red'],
      ['recovered_monitoring', '--accent'],
      ['completed', '--green'],
      ['closed', '--gray'],
      ['delivery_abandoned', '--gray'],
      ['mine_review_requested', '--yellow'],
      ['mine_changes_requested', '--red'],
      ['mine_ready_to_merge', '--green'],
    ].filter(([key]) => issues || !['triage','backlog','verifying'].includes(key)),
    collapsed = new Set(['completed', 'closed', 'delivery_abandoned']);
  // A terminal column holds thousands of rows. Only the first PAGE cards of a column are built, and `shown` keeps how far
  // each column was expanded so that a re-render does not fold it again.
  const PAGE = 50,
    shown = new Map();
  function card(d) {
    let g = a(
      'div',
      'card' +
        (d.url ? '' : ' nolink') +
        (d.queue?.state === 'running' ? ' running' : '') +
        (d.kind === 'authored' ? ' mine' : '') +
        (d.kind === 'issue' ? ' issue' : ''),
    );
    if (selected?.(d)) g.classList.add('selected');
    const meta = a('div', 'meta');
    const ref = a(d.url ? 'a' : 'span', 'ref', d.pr_number ? (d.repository.split('/')[1] || d.repository) + '#' + d.pr_number : d.repository);
    if (d.url) Object.assign(ref, {href:d.url, target:'_blank', rel:'noopener noreferrer'});
    meta.append(ref);
    if (d.author) meta.append(avatar(d.author));
    const title = a('button', 'title', d.title || ref.textContent);
    if (modal) title.setAttribute('aria-haspopup', 'dialog');
    g.onclick = event => { if (!event.target.closest('a')) openSide(d); };
    g.append(meta, title);
    let h = a('div', 'tags'),
      D = queueTag(d);
    if (d.production_action) h.append(a('span','tag err',d.production_action.reason + ' · ' + d.production_action.members.length + ' PR'));
    else if (D) h.append(D);
    if (d.close_failure) h.append(a('span','tag err','Close PR 失敗 ' + d.close_failure.attempts + '回' + (d.close_failure.retrying ? ' · 再試行中' : '')));
    if (d.kind === 'issue') h.append(a('span', 'tag kind', 'issue'));
    if (d.kind === 'mail') h.append(a('span', 'tag kind', 'mail'));
    if (!d.url) h.append(a('span', 'tag', 'リンクなし'));
    if (d.action) h.append(a('span', 'tag', d.action));
    if (d.followup) {
      h.append(a('span', 'tag', [d.followup.reason, d.followup.assignee].filter(Boolean).join(' · ')));
    }
    if (d.kind === 'issue' && d.added_at) h.append(a('span', 'tag', `age ${elapsed(d.added_at)}`));
    if (d.last_error) {
      let T = a('span', 'tag err', '!');
      (T.title = d.last_error), h.append(T);
    }
    if (h.childElementCount) g.append(h);
    if (!d.decisionCard) return g;
    const group = a('div', 'decision-row');
    group.append(g, decisionForm(d.decisionCard));
    return group;
  }
  function moreButton(status, rows, limit) {
    const button = a('button', 'more'),
      label = () => (button.textContent = `もっと見る（残り ${rows.length - limit} 件）`);
    button.onclick = () => {
      button.before(...rows.slice(limit, (limit += PAGE)).map(card));
      shown.set(status, limit);
      if (limit < rows.length) label();
      else button.remove();
    };
    label();
    return button;
  }
  function column(status, color, rows) {
    let s = a('section', 'col' + (rows.length || (status === "human_required" && hasHeld?.()) ? '' : ' empty') + (collapsed.has(status) ? ' collapsed' : '')),
      l = a('header'),
      u = a('span', 'dot');
    s.dataset.status = status;
    u.style.color = `var(${color})`;
    // Only this column changes, so the others keep their cards and scroll position.
    l.tabIndex = 0;
    l.setAttribute('role','button');
    l.setAttribute('aria-expanded', String(!collapsed.has(status)));
    l.onkeydown = event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); l.click(); }
    };
    l.onclick = () => {
      if (!collapsed.delete(status)) collapsed.add(status);
      const replacement = column(status, color, rows);
      const focused = document.activeElement === l;
      s.replaceWith(replacement);
      if (focused) replacement.firstElementChild.focus({preventScroll:true});
    };
    l.append(u, a('span', 'name', status), a('span', 'count', rows.length));
    let p = a('div', 'cards');
    if (!collapsed.has(status)) {
      const limit = shown.get(status) ?? PAGE;
      p.append(...rows.slice(0, limit).map(card));
      if (rows.length > limit) p.append(moreButton(status, rows, limit));
      if (status === "human_required") appendHeld?.(p);
    }
    return s.append(l, p), s;
  }
  function render(rows, search = '') {
    const colors = new Map(columns),
      groups = new Map(columns.map(([status]) => [status, []]));
    const query = search.trim().toLowerCase();
    for (const d of rows) {
      if (query && ![d.repository + '#' + d.pr_number, d.title, d.author, d.url, d.status, boardStatus(d), d.action]
        .some(value => value?.toLowerCase().includes(query))) continue;
      const status = boardStatus(d);
      if (!groups.has(status)) groups.set(status, []);
      groups.get(status).push(d);
    }
    const scrolled = new Map([...board.querySelectorAll('.col')].map(col => [col.dataset.status, col.querySelector('.cards').scrollTop]));
    board.replaceChildren(
      ...[...groups].map(([status, rows]) => column(status, colors.get(status) ?? '--gray',
        rows.sort((d, g) => (g.priority ?? 0) - (d.priority ?? 0) || (g.updated_at ?? '').localeCompare(d.updated_at ?? '')))),
    );
    for (const col of board.children) {
      const top = scrolled.get(col.dataset.status);
      if (top) col.querySelector('.cards').scrollTop = top;
    }
  }
  return {render, resetPages:() => shown.clear()};
}

export function decisionControls(question, {key, busy, drafts, submit, free = true}) {
  const controls = a('div','opts');
  const kinds = new Map([['Close PR','danger'],['Hold','mute'],['Retry','mute']]);
  for (const choice of question.options) {
    const option = question.option_labels?.[choice];
    const label = option?.label || choice;
    const button = a('button', kinds.get(choice), label + (busy === choice ? '…' : ''));
    button.type = 'button';
    button.disabled = !!busy;
    if (option?.description) button.title = option.description;
    button.onclick = () => submit(choice,false);
    controls.append(button);
  }
  if (free) {
    const input = a('input','free');
    input.dataset.key = key;
    input.placeholder = busy === 'Other' ? 'Sending…' : 'Other (Enter to send)';
    input.setAttribute('aria-label','自由記述で回答');
    input.maxLength = 2000;
    input.disabled = !!busy;
    input.value = drafts.get(key) ?? '';
    input.oninput = () => drafts.set(key,input.value);
    input.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing && !event.repeat && input.value.trim())
        submit(input.value,true);
    };
    controls.append(input);
  }
  return controls;
}
