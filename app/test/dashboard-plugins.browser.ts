// Build first. LEDGER_URL runs the same navigation and chart checks against the local service.
import assert from "node:assert/strict";
import puppeteer from "puppeteer-core";

const ids = ["ledger-flow","issue-counts","issue-first-p90","quota-7d","quota-5h","host-health"];
const samples = [0,1,2,5].map((offset,i) => ({time: Date.now()-(5-offset)*900000, pressure:i===1?"warning":"normal", disk: 12+i}));
const server = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/api/dashboard-plugins") return Response.json(ids);
    if (path === "/api/issue-metrics") {
      const start = Date.now()-86400000;
      return Response.json({complete:true,daily:[{start,created:1,reopened:0,closed:0}],hourly:[]});
    }
    if (path === "/api/host-history") return Response.json(samples);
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
  await page.goto(base);
  await page.waitForSelector(".metric svg");
  assert.equal(await page.evaluate(() => location.hash),"#dash");
  assert.deepEqual(await page.$$eval("#view button",nodes => nodes.map(n => n.dataset.v)),["dash","ledger","decide"]);
  const positions = await page.$$eval("#view button", nodes => nodes.map(n => n.getBoundingClientRect().left));
  assert.ok(positions[0] < positions[1] && positions[1] < positions[2]);
  await page.focus('#view [data-v="dash"]');
  for (const next of ["ledger", "decide"]) {
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement)?.dataset.v), next);
  }
  assert.equal(await page.$("#plugin-settings, #kind, #log"),null);
  assert.equal(await page.$eval("#performance-monitoring", h => h.textContent), "Performance Monitoring");
  assert.ok(await page.$('::-p-aria(Performance Monitoring[role="region"])'));
  await page.waitForFunction(() => document.querySelector("#dash-plugins")?.textContent?.includes("Quota Weekly") && document.querySelector("#dash-charts")?.textContent?.includes("Issue 件数"));
  const titles = await page.$$eval(".panel h2",nodes => nodes.map(n=>n.textContent).join(" "));
  for (const title of ["cumulative flow","ディスク空き率","メモリ圧力","Issue 件数","Quota Weekly","5時間枠"]) assert.ok(titles.includes(title),title);
  const plot = await page.$(".metric svg");
  await plot!.evaluate(node => (node as SVGSVGElement).focus());
  await page.keyboard.press("Home");
  const first = await page.$eval(".metric output",n=>n.textContent);
  await page.keyboard.press("End");
  assert.notEqual(await page.$eval(".metric output",n=>n.textContent),first);
  if (!process.env.LEDGER_URL) assert.equal(await page.$eval(".metric path",p=>p.getAttribute("d")!.split(" M").length-1),2);
  await Promise.all([page.waitForResponse(r=>r.url().includes("host-history?hours=6")),page.select('#dash-plugins select',"6")]);
  await page.click('[data-v="ledger"]');
  await page.waitForSelector("body.ledger");
  await page.type("#q","impossible-query-for-regression-test");
  assert.equal(await page.$(".card"),null);
  await page.click('[data-v="decide"]');
  await page.waitForSelector("body.decide");
  await page.goBack();
  await page.waitForSelector("body.ledger");
  for (const view of ["ledger", "dash", "decide"]) {
    await page.goto(base+"#"+view);
    await page.reload();
    await page.waitForSelector("body."+view);
    assert.equal(await page.evaluate(() => location.hash), "#"+view);
  }
  for (const alias of ["log","board"]) {
    await page.goto(base+"#"+alias);
    await page.waitForFunction(()=>location.hash==="#ledger");
  }
  assert.ok(!requests.includes("/api/logs"));
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
  server.stop(true);
}
