// Build first. LEDGER_URL runs the same navigation and chart checks against the local service.
import assert from "node:assert/strict";
import puppeteer from "puppeteer-core";
import { HOST_PANELS } from "../src/host-health.ts";

const ids = ["ledger-flow","task-counts","task-first-p90","quota-7d","quota-5h",...HOST_PANELS];
const samples = [0,1,2,5].map((offset,i) => ({time: Date.now()-(5-offset)*900000, pressure:i===1?"warning":"normal", disk: 12+i}));
// bun is missing from one sample, which a dotted line must bridge.
const top = ([["agent",[150,900,300,250]],["bun",[80,null,60,70]]] as [string,(number|null)[]][]).flatMap(([name,values]) =>
  values.flatMap((pct,i) => pct === null ? [] : [{time:samples[i].time,name,pct}]));
const server = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/api/dashboard-plugins") return Response.json(ids);
    if (path === "/api/task-metrics") {
      const start = Date.now()-86400000;
      return Response.json({complete:true,daily:[{start,created:1,reopened:0,closed:0}],hourly:[]});
    }
    if (path === "/api/host-history") return Response.json({rows: samples, top});
    if (path === "/api/decisions") return Response.json([{url:"https://github.com/o/r/pull/7",repository:"o/r",pr_number:7,title:"needs a call",reason:"human_required",head:"abc",question:"Merge?",options:["Approve","Hold"],asked_at:new Date().toISOString(),held:false}]);
    if (path.startsWith("/api/")) return Response.json([]);
    return new Response(Bun.file(import.meta.dir+"/../dist"+(path==="/" ? "/index.html" : path)));
  },
});
const browser = await puppeteer.launch({executablePath:process.env.CHROME_PATH,headless:true});
try {
  const page = await browser.newPage();
  const errors: string[] = [], requests: string[] = [];
  page.on("pageerror",e => errors.push(String(e)));
  page.on("request",r => requests.push(new URL(r.url()).pathname));
  const base = process.env.LEDGER_URL ?? server.url.href;
  if (!process.env.LEDGER_URL) await page.evaluateOnNewDocument(() => {
    const interval = window.setInterval.bind(window);
    window.setInterval = ((callback: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms===60000) (window as any).refreshHost = callback;
      return interval(callback,ms,...args);
    }) as typeof window.setInterval;
  });
  await page.goto(base);
  await page.waitForSelector(".metric svg");
  assert.equal(await page.evaluate(() => location.hash),"#dash");
  assert.deepEqual(await page.$$eval("#view button",nodes => nodes.map(n => n.dataset.v)),["dash","ledger"]);
  const positions = await page.$$eval("#view button", nodes => nodes.map(n => n.getBoundingClientRect().left));
  assert.ok(positions[0] < positions[1]);
  await page.focus('#view [data-v="dash"]');
  for (const next of ["ledger"]) {
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement)?.dataset.v), next);
  }
  assert.equal(await page.$("#plugin-settings, #kind, #log"),null);
  assert.equal(await page.$("#performance-monitoring"), null);
  await page.waitForFunction(() => document.querySelector("#dash-plugins")?.textContent?.includes("Quota Weekly") && document.querySelector("#dash-charts")?.textContent?.includes("Task 件数"));
  const titles = await page.$$eval(".panel h2",nodes => nodes.map(n=>n.textContent).join(" "));
  for (const title of ["cumulative flow","Performance Monitoring · ディスク空き率","Performance Monitoring · メモリ圧力","Performance Monitoring · CPU 上位プロセス","Task 件数","Quota Weekly","5時間枠"]) assert.ok(titles.includes(title),title);
  const plot = await page.$(".metric");
  await plot!.evaluate(node => (node as HTMLElement).focus());
  await page.keyboard.press("Home");
  const first = await page.$eval(".metric output",n=>n.textContent);
  await page.keyboard.press("End");
  assert.notEqual(await page.$eval(".metric output",n=>n.textContent),first);
  if (!process.env.LEDGER_URL) assert.equal(await page.$eval(".metric path",n=>n.getAttribute("d")!.split("M").length-1),2);
  if (!process.env.LEDGER_URL) {
    const cpu = await page.$$eval(".metric",els=>{
      const el = els.find(e=>e.querySelector("h2")?.textContent?.includes("CPU 上位プロセス"))!;
      return {
        legend:[...el.querySelectorAll("div span")].map(n=>n.textContent),
        paths:[...el.querySelectorAll("path")].map(n=>[n.hasAttribute("stroke-dasharray"),n.getAttribute("d")!.split("M").length-1]),
        circles:[...el.querySelectorAll("path")].at(-1)!.parentElement!.querySelectorAll(":scope > circle[r='2']").length,
        axis:[...el.querySelectorAll("svg text")].slice(0,5).map(n=>n.textContent),
      };
    });
    assert.deepEqual(cpu.legend.slice(0,2),["agent","bun"]);
    assert.deepEqual(cpu.paths.slice(0,4),[[true,1],[false,2],[true,2],[false,3]]);
    assert.equal(cpu.circles,0);
    assert.deepEqual(cpu.axis,["0%","250%","500%","750%","1000%"]);
    const firstChart = await page.$(".metric");
    const before = await firstChart!.$$eval("circle",els=>els.length);
    samples.push({time:Date.now()-1000,pressure:"normal",disk:42},{time:Date.now()-86400001,pressure:"normal",disk:1});
    await page.evaluate(()=>(window as any).refreshHost());
    await page.waitForFunction((n)=>document.querySelector(".metric")?.querySelectorAll("circle").length===n+1,{},before);
    const ticks = await page.$$eval(".metric:first-child svg text[y='160']",els=>els.slice(0,5).map(el=>el.textContent));
    assert.equal(ticks.length,5);
    assert.equal(ticks[0],ticks[4]?.replace(" JST",""));
    for (const width of [1280,390]) {
      await page.setViewport({width,height:800});
      const bounds = await page.evaluate(()=>{
        const rect = (s:string)=>document.querySelector(s)!.getBoundingClientRect();
        const issue=rect('[data-graph-id="task-counts"]'), perf=rect(".metric"), table=rect("#task-table"), plugins=rect("#dash-plugins");
        return {below:issue.bottom<=perf.top,wide:Math.abs(issue.width-perf.width)<1,tableLast:plugins.bottom<=table.top};
      });
      assert.deepEqual(bounds,{below:true,wide:true,tableLast:true});
    }
  }
  await page.click('[data-v="ledger"]');
  await page.waitForSelector("body.ledger");
  await page.type("#q","impossible-query-for-regression-test");
  assert.equal(await page.$(".card"),null);
  if (!process.env.LEDGER_URL) {
    await page.evaluate(() => { (document.getElementById("q") as HTMLInputElement).value = ""; document.getElementById("q")!.dispatchEvent(new Event("input")); });
    await page.waitForSelector("#board .card .q");
    assert.equal(await page.$eval("#board .col:first-child .name", n => n.textContent), "human_required");
    assert.equal(await page.$eval("#decidecount", n => n.closest("[data-v]")!.getAttribute("data-v")), "ledger");
    await page.click("#board .card .title");
    await page.waitForSelector("#side .q");
    assert.equal(await page.$eval("#side", n => n.children[1].classList.contains("q")), true);
  }
  for (const view of ["ledger", "dash"]) {
    await page.goto(base+"#"+view);
    await page.reload();
    await page.waitForSelector("body."+view);
    assert.equal(await page.evaluate(() => location.hash), "#"+view);
  }
  for (const alias of ["log","board","decide"]) {
    await page.goto(base+"#"+alias);
    await page.waitForFunction(()=>location.hash==="#ledger");
  }
  assert.ok(!requests.includes("/api/logs"));
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
  server.stop(true);
}
