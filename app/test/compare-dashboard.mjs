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
  open:3,ageDays:{median:1,p90:3},first:1,firstHours:{median:2,p90:2}});
const snapshot = {complete:false,covered:1,repositories:2,daily:[row(start,day)],hourly:[row(start,hour)]};
const cards = [{url:"https://github.com/example-org/example/pull/1",kind:"review",repository:"example-org/example",
  pr_number:1,status:"queued",title:"Dashboard fixture",added_at:new Date(start).toISOString()}];
const browser = await puppeteer.launch({executablePath:process.env.CHROME_BIN, headless:true, args:["--no-sandbox"]});
async function inspect(remote) {
  const page = await browser.newPage();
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
      const fixture = path === "/api/rows" ? cards : path === "/api/issue-metrics" ? snapshot : path === "/api/dashboard-plugins" ? ["ledger-flow","issue-counts"] : [];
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
    for (const unit of ["daily","hourly","weekly"]) {
      await page.select("#issue-unit",unit);
      if (unit === "hourly") await page.select("#issue-date","2026-12-04");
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
try { assert.deepEqual(await inspect(true),await inspect(false)); }
finally { await browser.close(); }
