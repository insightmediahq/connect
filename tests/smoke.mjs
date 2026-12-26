// Smoke test for the Connect page. Run: npm test   (or: node tests/smoke.mjs [path/to/index.html])
//
// Serves index.html locally, stubs the token endpoint (so no real creator link is needed and nothing
// reaches the production log), loads the REAL Phyllo SDK from its CDN, then taps each Connect button
// on a fresh page. A tap FAILS if the page throws or the page reports a launchError within ~3s, or if
// the Phyllo widget never engages (no iframe at any point AND no widget event reported). This is the
// check that would have caught the 11-30 bug (every Connect button silently dead).
//
// Note: the fake token is rejected by Phyllo, so within a second or so the SDK fires "tokenExpired",
// the page swaps to its "Link expired" card and the widget iframe is removed. That is expected here
// and is itself proof the handlers registered and open() ran, so a widget event counts as engagement.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { testTikTokInsights } from "./tiktok-insights.mjs";
import { chromium } from "playwright";

const here = path.dirname(fileURLToPath(import.meta.url));
const htmlPath = path.resolve(process.argv[2] || path.join(here, "..", "index.html"));
const html = fs.readFileSync(htmlPath);

const callback = fs.readFileSync(path.join(path.dirname(htmlPath), "tiktok-callback", "index.html"));

const ENDPOINT = "**/functions/v1/phyllo-connect*";
const FAKE_CONFIG = {
  ok: true, slug: "test-creator", environment: "sandbox",
  userId: "00000000-0000-0000-0000-000000000000", token: "fake", clientDisplayName: "Insight Media",
  connected_platforms: [],
  workPlatformIds: {
    instagram: "9bb8913b-ddd9-430b-a66a-d74d846e6c66",
    tiktok: "de55aeec-0dc8-4119-bf90-16b3d1f0c987",
    youtube: "14d9ddf5-51c6-415e-bde6-f8ed36ad7054"
  }
};
const CORS = { "access-control-allow-origin": "*" };
const PLATFORMS = ["Instagram", "TikTok", "YouTube"];

const server = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(req.url.split("?")[0] === "/connect/tiktok-callback/" ? callback : html); });
await new Promise(r => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/connect/?slug=test-creator&exp=9999999999&sig=x`;

const browser = await chromium.launch();
const failures = [];

for (let i = 0; i < PLATFORMS.length; i++) {
  const name = PLATFORMS[i];
  const page = await (await browser.newContext()).newPage();
  const pageErrors = [], posts = [];
  // Record whether the Phyllo iframe ever appeared (it can be removed again within the 3s window).
  await page.addInitScript(() => {
    window.__phylloIframeSeen = false;
    var check = function () {
      var f = document.getElementsByTagName("iframe");
      for (var j = 0; j < f.length; j++) if ((f[j].src || "").indexOf("https://connect.getphyllo.com") === 0) window.__phylloIframeSeen = true;
    };
    new MutationObserver(check).observe(document, { childList: true, subtree: true, attributes: true });
  });
  page.on("pageerror", e => pageErrors.push(e.message));
  await page.route(ENDPOINT, route => {
    const req = route.request();
    if (req.method() === "POST") {
      try { posts.push(JSON.parse(req.postData() || "{}")); } catch (e) { posts.push({ event: "unparseable" }); }
      return route.fulfill({ status: 202, headers: CORS, contentType: "application/json", body: "{}" });
    }
    return route.fulfill({ status: 200, headers: CORS, contentType: "application/json", body: JSON.stringify(FAKE_CONFIG) });
  });
  await page.goto(url);
  try {
    await page.waitForSelector("#list .row .btn", { timeout: 15000 });
  } catch (e) { failures.push(`${name}: Connect buttons never rendered`); await page.context().close(); continue; }
  const buttons = await page.locator("#list .row .btn").count();
  if (buttons !== PLATFORMS.length) failures.push(`${name}: expected ${PLATFORMS.length} Connect buttons, found ${buttons}`);

  // Page errors before the tap (e.g. SDK failed to load) count too.
  await page.locator("#list .row .btn").nth(i).click();
  await page.waitForTimeout(3000);

  const iframe = await page.evaluate(() => window.__phylloIframeSeen);
  const widgetEvents = posts.filter(p => ["tokenExpired", "exit", "connectionFailure", "accountConnected", "accountDisconnected"].indexOf(p.event) !== -1).map(p => p.event);
  const launchErrors = posts.filter(p => p.event === "launchError");
  const note = ((await page.locator("#status").textContent({ timeout: 500 }).catch(() => null)) || "").trim(); const h1 = await page.locator("h1").first().textContent().catch(() => "");
  console.log(`${name}: h1="${h1}" iframeSeen=${iframe} widgetEvents=[${widgetEvents}] pageErrors=${pageErrors.length} launchErrors=${launchErrors.length}${note ? ` note="${note}"` : ""}`);
  if (pageErrors.length) failures.push(`${name}: page error: ${pageErrors.join(" | ")}`);
  if (launchErrors.length) failures.push(`${name}: launchError reported: ${launchErrors.map(p => p.reason).join(" | ")}`);
  if (!iframe && !widgetEvents.length) failures.push(`${name}: tapping Connect did nothing (no Phyllo widget iframe, no widget event)`);
  await page.context().close();
}

await testTikTokInsights(browser, url, FAKE_CONFIG, failures);
await browser.close();
server.close();

if (failures.length) {
  console.error("\nSMOKE TEST FAILED:\n - " + failures.join("\n - "));
  process.exit(1);
}
console.log("\nSmoke test passed: Phyllo widgets and TikTok insights flows passed.");
