import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { show } from "./ui-navigation.mjs";

const extensionPath = path.resolve(process.env.TABWISE_EXTENSION_PATH || ".");
const profile = await mkdtemp(path.join(os.tmpdir(), "tabwise-page-actions-"));
const server = createServer((request, response) => {
  response.setHeader("content-type", "text/html;charset=utf-8");
  response.end("<title>Single page fixture</title><main>Single page sleep/restore fixture</main>");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}/page`;
let context;
function popupReader(cdp, sessionId) {
  let sequence = 0;
  const pending = new Map();
  cdp.on("Target.receivedMessageFromTarget", (event) => {
    if (event.sessionId !== sessionId) return;
    const message = JSON.parse(event.message), entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id); clearTimeout(entry.timer);
    message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result);
  });
  return async (expression) => {
    const id = ++sequence;
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error("popup response timeout")); }, 5000);
      pending.set(id, { resolve, reject, timer });
    });
    await cdp.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id, method: "Runtime.evaluate",
      params: { expression, returnByValue: true, awaitPromise: true } }) });
    const result = await response;
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
}
try {
  context = await chromium.launchPersistentContext(profile, { channel: "msedge", headless: true,
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`] });
  const worker = context.serviceWorkers().find((item) => item.url().includes("service-worker.js"))
    || await context.waitForEvent("serviceworker", { timeout: 15000 });
  const origin = `chrome-extension://${new URL(worker.url()).host}`;
  const web = await context.newPage(); await web.goto(url);
  const control = await context.newPage(); await control.goto(`${origin}/src/sidepanel/sidepanel.html#resources`);
  control.setDefaultTimeout(8000);
  const send = (type, extra = {}) => control.evaluate(({ type, extra }) => chrome.runtime.sendMessage({ type, ...extra }), { type, extra });
  await send("updateSettings", { settings: { autoSuspend: false, resourceSamplingMode: "off" } });
  const page = (await send("getDashboard")).tabs.find((item) => item.url === url);
  await show(control, "#renderer-diagnostics");
  const button = control.locator(`#renderer-diagnostics [data-page-action="suspend"][data-page-tab="${page.id}"]`);
  await button.waitFor();
  await button.click();
  await control.locator(".page-action-dialog [data-page-cancel]").click();
  assert.equal(web.url(), url);
  await button.click();
  await control.locator(".page-action-dialog [data-page-confirm]").click();
  await web.waitForURL(/suspended\.html/);
  await control.locator(`#renderer-diagnostics [data-page-action="restore"][data-page-tab="${page.id}"]`).click();
  await web.waitForURL(url);
  await control.locator("#nav-pages").click();
  await control.locator("#page-search").fill("Single page fixture");
  await control.locator(`#search-results [data-page-action="suspend"][data-page-tab="${page.id}"]`).waitFor();

  await send("updateSettings", { settings: { suspensionStrategy: "native-discard" } });
  await web.bringToFront();
  const current = (await send("getDashboard")).tabs.find((item) => item.id === page.id);
  assert.equal(current.active, true);
  await web.reload();
  await control.waitForFunction(async (old) => (await chrome.runtime.sendMessage({ type: "getDashboard" })).tabs
    .find((tab) => tab.id === old.id).documentVersion !== old.documentVersion, current);
  const stale = await send("directSuspendTab", { tabId: current.id, allowActive: true, confirmed: true,
    expectedUrl: current.url, expectedDocumentVersion: current.documentVersion });
  assert.equal(stale.ok, false);
  assert.equal(web.url(), url);
  const fresh = (await send("getDashboard")).tabs.find((item) => item.id === page.id);
  await control.evaluate(() => chrome.action.openPopup());
  const cdp = await context.browser().newBrowserCDPSession();
  let target;
  for (let attempt = 0; attempt < 50; attempt++) {
    target = (await cdp.send("Target.getTargets")).targetInfos.find((item) => item.url.endsWith("/src/popup/popup.html"));
    if (target) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(target, "actual action popup must open");
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: false });
  const popup = popupReader(cdp, sessionId);
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await popup('!document.querySelector("#current-page-control button")?.disabled')) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(await popup(`document.querySelector("#current-page-control button").dataset.pageTab`), String(fresh.id));
  await popup('document.querySelector("#current-page-control button").click(); true');
  assert.equal(await popup('document.querySelector(".page-action-dialog").open'), true);
  await popup('document.querySelector("[data-page-confirm]").click(); true').catch(() => {});
  await web.waitForURL(/suspended\.html/);
  const recordId = new URL(web.url()).hash.slice(1);
  const record = await worker.evaluate(async (id) => (await chrome.storage.local.get("suspensionRecords")).suspensionRecords[id], recordId);
  assert.equal(record.mode, "placeholder", "current page uses its explicit local recovery mode");
  assert.equal((await send("restoreRecord", { recordId })).ok, true);
  await web.waitForURL(url);
  console.log(`Page actions PASS: Edge ${context.browser().version()}, resource/search single actions, cancel, active-page suspension, stale-document refusal and restore`);
} finally { await context?.close(); await new Promise((resolve) => server.close(resolve)); await rm(profile, { recursive: true, force: true }); }
