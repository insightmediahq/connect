import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

const base = "https://sharjbykcpvcghoxxrhc.supabase.co/functions/v1/";
const link = { slug: "test-creator", exp: "9999999999", sig: "x" };
const retry = "That didn't finish. Please tap your link again, or tell your manager.";
const connected = "TikTok insights connected. You can close this page.";
const authorize = "https://www.tiktok.com/v2/auth/authorize?state=fixture";
const respond = (route, json, status = 200) => route.fulfill({ status, json, headers: { "access-control-allow-origin": "*" } });
const button = page => page.getByRole("button", { name: "Connect TikTok (insights)", exact: true });

export async function testTikTokInsights(browser, url, config, failures) {
  const callback = new URL("tiktok-callback/", url).href;
  const exchange = { auth_code: "fixture-code", state: "fixture-state" };
  const withCode = callback + "?code=fixture-code&state=fixture-state";
  const dir = process.env.CONNECT_SCREENSHOT_DIR;
  if (dir) await fs.mkdir(dir, { recursive: true });

  async function test(name, run) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const events = [], starts = [], callbacks = [], errors = [];
    page.on("pageerror", error => errors.push(error.message));
    try {
      await page.route(base + "**", route => {
        errors.push("Unexpected INTEL request: " + new URL(route.request().url()).pathname);
        return route.abort();
      });
      await page.route(base + "phyllo-connect*", route => {
        if (route.request().method() === "POST") {
          events.push(route.request().postDataJSON());
          return respond(route, {}, 202);
        }
        return respond(route, config);
      });
      // Only the existing widget smoke tests need the real SDK.
      await page.route("https://cdn.getphyllo.com/**", route => route.fulfill({ body: "" }));
      async function stub(endpoint, requests, body, status) {
        await page.route(base + endpoint, route => {
          assert.equal(route.request().method(), "POST");
          requests.push(route.request().postDataJSON());
          return respond(route, body, status);
        });
      }
      await run(page, {
        events, starts, callbacks,
        start: (body, status) => stub("tiktok-biz-start", starts, body, status),
        exchange: (body, status) => stub("tiktok-biz-callback", callbacks, body, status)
      });
      assert.deepEqual(errors, []);
      if (dir) await page.screenshot({ path: path.join(dir, name.replace(/[^a-z0-9-]+/gi, "-") + ".png"), fullPage: true });
      console.log(name + ": passed");
    } catch (e) {
      failures.push(name + ": " + e.message);
    } finally {
      await context.close();
    }
  }

  await test("connect page: no link, no tiktok button", async page => {
    for (const missing of Object.keys(link)) {
      const partial = new URL(url);
      partial.searchParams.delete(missing);
      await page.goto(partial.href);
      assert.equal(await button(page).count(), 0);
    }
  });
  await test("connect page: signed link shows both TikTok connections", async page => {
    await page.goto(url);
    await button(page).waitFor();
    assert.equal(await page.locator("#list .row").count(), 3);
    assert.ok(await page.getByText(/First turn on Analytics/).isVisible());
  });
  await test("connect page: start opens TikTok authorization", async (page, api) => {
    await api.start({ authorize_url: authorize });
    await page.route(authorize, route => route.fulfill({ body: "Authorization fixture" }));
    await page.goto(url);
    await button(page).click();
    await page.waitForURL(authorize);
    assert.deepEqual(api.starts, [link]);
  });
  await test("connect page: start 403 shows link message", async (page, api) => {
    await api.start({ error: "link_invalid" }, 403);
    await page.goto(url);
    await button(page).click();
    await page.getByRole("heading", { name: "This link has expired" }).waitFor();
  });
  await test("connect page: start failure reports launchError", async (page, api) => {
    await api.start({ error: "unavailable" }, 503);
    await page.goto(url);
    const report = page.waitForResponse(base + "phyllo-connect");
    await button(page).click();
    await report;
    await page.getByText(/That didn't open/).waitFor();
    assert.ok(await button(page).isEnabled());
    assert.deepEqual(api.events, [{ ...link, event: "launchError", platform: "tiktok-insights", reason: "tiktok_biz_start_failed:503" }]);
  });

  for (const [name, body, status, message] of [
    ["already_linked message", { error: "already_linked" }, 409, "This TikTok account is already connected for another creator. Tell your manager."],
    ["identity_changed message", { error: "identity_changed" }, 409, "This creator is already connected with a different TikTok account. Tell your manager."],
    ["limited", { status: "connected_limited" }, 200, "Connected. Some numbers need extra TikTok permissions; your manager will follow up if they're needed."],
    ["analytics off", { status: "analytics_off" }, 200, "Almost there: TikTok Analytics is off on this account. Turn it on (Profile → ☰ → Creator tools → Analytics → Turn on), wait a day, then tap your link again."],
    ["unknown status generic", { status: "new_status" }, 200, retry],
    ["reload after success does not repost", { status: "connected" }, 200, connected]
  ]) {
    await test("callback page: " + name, async (page, api) => {
      await api.exchange(body, status);
      await page.goto(withCode);
      await page.getByText(message, { exact: true }).waitFor();
      assert.equal(page.url(), callback);
      assert.equal(await page.locator("script[src]").count(), 0);
      await page.reload();
      await page.getByText(message, { exact: true }).waitFor();
      assert.deepEqual(api.callbacks, [exchange]);
    });
  }
  await test("callback page: denied shows retry", async (page, api) => {
    await api.exchange({ status: "connected" });
    await page.goto(withCode + "&error=access_denied&error_description=Declined");
    await page.getByText(retry).waitFor();
    assert.equal(page.url(), callback);
    assert.deepEqual(api.events, []);
    const report = page.waitForResponse(base + "phyllo-connect");
    await page.goto(withCode + "&error=access_denied&" + new URLSearchParams(link));
    await report;
    await page.getByText(retry).waitFor();
    assert.equal(page.url(), callback);
    assert.deepEqual(api.callbacks, []);
    assert.deepEqual(api.events, [{ ...link, event: "launchError", platform: "tiktok-insights", reason: "tiktok_biz_denied:access_denied" }]);
  });
}
