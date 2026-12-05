// Run after bun run build with CHROME_PATH pointing to a Chrome executable.
import assert from "node:assert/strict";
import puppeteer from "puppeteer-core";

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/api/")) return Response.json([]);
    return new Response(Bun.file(import.meta.dir + "/../dist" + (path === "/" ? "/index.html" : path)));
  },
});
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH, headless: true });
try {
  const page = await browser.newPage();
  await page.setRequestInterception(true);
  let requests = 0;
  let status = 200;
  let sample: object | null = { freshness: "fresh", time: 1700000000000, pressure: "normal", disk: 0 };
  page.on("request", req => {
    if (!req.url().endsWith("/api/host-health")) return void req.continue();
    requests++;
    void req.respond({ status, contentType: "application/json", body: JSON.stringify(sample) });
  });
  await page.evaluateOnNewDocument(() => {
    const timers = new Map<number, () => void>();
    let next = -1;
    const schedule = window.setTimeout.bind(window);
    const cancel = window.clearTimeout.bind(window);
    window.setTimeout = (handler, delay, ...args) => {
      if (delay !== 30000 || typeof handler !== "function") return schedule(handler, delay, ...args);
      timers.set(next, () => handler(...args));
      return next--;
    };
    window.clearTimeout = id => {
      if (id !== undefined) timers.delete(id);
      cancel(id);
    };
    Object.assign(window, { advancePolls() {
      const callbacks = [...timers.values()];
      timers.clear();
      callbacks.forEach(run => run());
      return callbacks.length;
    } });
  });
  await page.goto(server.url.href + "#dash");
  await page.waitForSelector("body.dash");
  const advance = () => page.evaluate(() => (window as Window & { advancePolls(): number }).advancePolls());
  assert.equal(await advance(), 0);
  assert.equal(requests, 0);
  assert.equal(await page.$(".host-audit"), null);
  await page.click("#plugin-settings summary");
  await page.click("#plugin-settings input");
  const waitValue = (text: string) => page.waitForFunction(t => document.querySelector(".host-audit")?.textContent?.includes(t), {}, text);
  await waitValue("最新");
  await waitValue("0%");
  for (const width of [390, 1280]) {
    await page.setViewport({ width, height: 800 });
    assert.ok(await page.$eval(".host-audit", el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth));
  }
  await page.click('#view [data-v="log"]');
  assert.equal(await page.$(".host-audit"), null);
  assert.equal(await advance(), 0);
  assert.equal(requests, 1);
  sample = { freshness: "stale", time: 1700000000000, pressure: "warning", disk: 12 };
  await page.click('#view [data-v="dash"]');
  await waitValue("期限切れ");
  sample = null;
  await advance();
  await waitValue("観測なし");
  status = 503;
  await advance();
  await waitValue("取得失敗");
  await page.click("#plugin-settings input");
  const count = requests;
  assert.equal(await advance(), 0);
  assert.equal(requests, count);
} finally {
  await browser.close();
  server.stop(true);
}
