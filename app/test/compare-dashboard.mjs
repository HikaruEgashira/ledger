// Run after bun run build. Pass the remote dashboard checkout so both normal browser entry points run.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {resolve, join} from "node:path";
import puppeteer from "puppeteer-core";

const checkout = process.argv[2];
if (!checkout) throw Error("Expected a remote dashboard checkout path");
const now = Date.UTC(2026, 11, 5, 8), day = 86400000, hour = 3600000;
const start = Date.UTC(2026, 11, 3, 15);
const row = (start, width) => ({start,end:start+width,created:2,reopened:1,closed:2,net:1,completed:null,
  open:3,ageDays:{min:0,q1:.5,median:1,q3:2,max:4,p90:3},first:1,firstHours:{median:2,p90:2}});
const snapshot = {complete:false,covered:1,repositories:2,daily:[row(start,day)],hourly:[row(start,hour)]};
const cards = [{url:"https://github.com/example-org/example/pull/1",kind:"review",repository:"example-org/example",
  pr_number:1,status:"queued",title:"Dashboard fixture",added_at:new Date(start).toISOString()}];
const browser = await puppeteer.launch({executablePath:process.env.CHROME_BIN, headless:true, args:["--no-sandbox"]});
async function inspect(remote, width) {
  const page = await browser.newPage();
  await page.setViewport({width,height:800,hasTouch:width<500});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.evaluateOnNewDocument(time => {
    Date.now = () => time;
    window.EventSource = class {addEventListener() {}};
  }, now);
  await page.setRequestInterception(true);
  page.on("request", async request => {
    const path = new URL(request.url()).pathname;
    const respond = (contentType, body) => request.respond({status:200,contentType,body});
    if (path.startsWith("/api/")) {
      const fixture = path === "/api/rows" ? cards : path === "/api/issue-metrics" ? snapshot : path === "/api/dashboard-plugins" ? ["ledger-flow","issue-counts","issue-age"] : [];
      return respond("application/json",JSON.stringify(fixture));
    }
    const entries = remote ? {
      "/":join(checkout,"src/web/index.html"), "/main.js":join(checkout,"src/web/main.js"),
      "/dashboard-plugins.js":import.meta.resolve("@hikae/ledger-core/dashboard").replace("file://",""),
      "/quota-chart.js":join(checkout,"src/web/quota-chart.mjs"),
    } : {"/":resolve(import.meta.dirname,"../dist/index.html")};
    const file = entries[path] ?? (!remote && /^\/index-[\w-]+\.js$/.test(path) ? resolve(import.meta.dirname,"../dist",path.slice(1)) : null);
    if (!file) return request.abort();
    return respond(path === "/" ? "text/html" : "text/javascript",await readFile(file));
  });
  try {
    await page.goto("http://dashboard.test/");
    await page.waitForSelector('[data-graph-id="issue-counts"] svg',{timeout:6000});
    const states = [];
    const age = '[data-graph-id="issue-age"]';
    await page.waitForSelector(age+' rect');
    const layout = await page.evaluate(()=>{
      const bounds = id => document.querySelector('[data-graph-id="'+id+'"]').getBoundingClientRect();
      const issue = bounds('issue-counts'), age = bounds('issue-age'), flow = bounds('ledger-flow');
      return {sameRow:Math.abs(issue.y-age.y)<1, fullWidth:Math.abs(issue.width-flow.width)<1};
    });
    assert.deepEqual(layout,{sameRow:width>700,fullWidth:width<=700});
    for (const graph of ['ledger-flow','issue-counts','issue-age']) {
      const panel = await page.$('[data-graph-id="'+graph+'"]');
      const svg = await panel.$('svg');
      await svg.evaluate(el=>el.scrollIntoView({block:'center'}));
      const box = await svg.boundingBox(), before = await panel.boundingBox();
      const x = Math.round(box.x + box.width*.55), y = Math.round(box.y + box.height*.4);
      if (width<500) await page.touchscreen.tap(x,y); else await page.mouse.move(x,y);
      const tooltip = await panel.$('output');
      const tip = await tooltip.boundingBox();
      assert.ok(tip && tip.x<=x+12 && tip.x+tip.width>=x-12 && tip.y<=y+12 && tip.y+tip.height>=y-12);
      assert.equal((await panel.boundingBox()).height,before.height);
      if (graph==='issue-age') assert.match(await tooltip.evaluate(el=>el.textContent),/3件.*Q1 0.5日/);
      await page.keyboard.press('Escape');
      assert.equal(await tooltip.boundingBox(),null);
      await panel.focus();
      await page.keyboard.press('Home');
      assert.ok(await tooltip.boundingBox());
      await page.keyboard.press('Escape');
      await page.mouse.move(0,0);
    }
    for (const unit of ["daily","weekly"]) {
      await page.click('.dashboard-periods button[value="'+unit+'"]');
      assert.equal(await page.$eval("#issue-unit",el=>el.value),unit);
      assert.equal(await page.$$eval("#view + .seg button", buttons => buttons.map(b => b.textContent).join(",")), "day,week");
      states.push(await page.evaluate(() => ({
        navigation:[...document.querySelectorAll("#view button")].map(button=>[button.dataset.v,button.textContent]),
        table:document.querySelector("#issue-table").innerHTML,
        charts:[...document.querySelectorAll('[data-graph-id="ledger-flow"],[data-graph-id="issue-counts"]')].map(el=>el.innerHTML),
        status:document.querySelector("#issue-status").textContent,
      })));
    }
    assert.deepEqual(errors,[]);
    return states;
  } finally { await page.close(); }
}
try { for (const width of [1280,390]) assert.deepEqual(await inspect(true,width),await inspect(false,width)); }
finally { await browser.close(); }
