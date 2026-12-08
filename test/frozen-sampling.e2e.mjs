import assert from "node:assert/strict";
import { createServer } from "node:http";
import path from "node:path";
import { chromium } from "playwright";

const extensionPath = path.resolve(process.env.TABWISE_EXTENSION_PATH || ".");
const hits = new Map();
const server = createServer((request, response) => {
  hits.set(request.url, (hits.get(request.url) || 0) + 1);
  response.setHeader("content-type", "text/html;charset=utf-8");
  response.end(`<title>TabWise sampling fixture ${request.url}</title><p>Isolated sampling fixture</p>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
let browser;

// Attach only the worker and extension/control documents. A debugger attached
// to the fixture itself can cause Edge to unfreeze it during this test.
function targetReader(cdp) {
  let sequence = 0;
  const pending = new Map();
  cdp.on("Target.receivedMessageFromTarget", (event) => {
    const message = JSON.parse(event.message);
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id); clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  });
  return async (targetId) => {
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: false });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id); reject(new Error(`Extension response timed out: ${method}`));
      }, 5000);
      pending.set(id, { resolve, reject, timer });
      cdp.send("Target.sendMessageToTarget", {
        sessionId, message: JSON.stringify({ id, method, params })
      }).catch((error) => { pending.delete(id); clearTimeout(timer); reject(error); });
    });
    await send("Runtime.enable");
    await send("Runtime.runIfWaitingForDebugger");
    return async (expression, { userGesture = false } = {}) => {
      const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
  };
}
async function waitFor(check) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Frozen sampling fixture did not settle");
}

try {
  browser = await chromium.launch({
    channel: "msedge", headless: true, ignoreDefaultArgs: ["--disable-extensions"],
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`]
  });
  const cdp = await browser.newBrowserCDPSession();
  const attach = targetReader(cdp);
  const workerTarget = await waitFor(async () => (await cdp.send("Target.getTargets")).targetInfos
    .find((target) => target.type === "service_worker" && target.url.includes("/service-worker.js")));
  const worker = await attach(workerTarget.targetId);
  await waitFor(() => worker('typeof chrome !== "undefined" && Boolean(chrome.runtime?.onMessage.hasListeners())'));
  await worker('chrome.storage.local.set({ settings: { autoSuspend: false, resourceSampling: false, resourceSamplingMode: "off" } })');
  await cdp.send("Target.createTarget", { url: `${baseUrl}/frozen` });
  await cdp.send("Target.createTarget", { url: `${baseUrl}/live` });
  const tabIds = await waitFor(() => worker(`chrome.tabs.query({}).then(tabs => {
    const frozen = tabs.find(tab => tab.url === ${JSON.stringify(baseUrl + "/frozen")} && tab.status === "complete");
    const live = tabs.find(tab => tab.url === ${JSON.stringify(baseUrl + "/live")} && tab.status === "complete");
    return frozen && live ? { frozen: frozen.id, live: live.id } : null;
  })`));
  const extensionOrigin = `chrome-extension://${new URL(workerTarget.url).host}`;
  const { targetId: controlId } = await cdp.send("Target.createTarget", { url: `${extensionOrigin}/src/options/options.html` });
  const control = await attach(controlId);
  await waitFor(() => control('document.querySelector("#settings-form")?.getAttribute("aria-busy") === "false"'));
  const { targetId: discardsId } = await cdp.send("Target.createTarget", { url: "edge://discards" });
  const discards = await attach(discardsId);
  await waitFor(() => discards(`(() => {
    const find = (root) => {
      const table = root.querySelector("#tab-discards-info-table-body");
      if (table) return table;
      for (const element of root.querySelectorAll("*")) {
        if (element.shadowRoot) { const table = find(element.shadowRoot); if (table) return table; }
      }
    };
    const table = find(document);
    const row = table && [...table.querySelectorAll("tr")].find(row => row.textContent.includes("TabWise sampling fixture /frozen"));
    const action = row && [...row.querySelectorAll('[is="action-link"]')].find(element => element.textContent.trim() === "[Freeze]");
    if (!action || action.hasAttribute("disabled")) return false;
    action.click(); return true;
  })()`));
  await waitFor(() => worker(`chrome.tabs.get(${tabIds.frozen}).then(tab => tab.frozen === true && !tab.discarded)`));
  await control(`(() => {
    document.querySelector('input[name="suspension-mode"][value="smart"]').checked = true;
    document.querySelector("#auto-suspend").checked = true;
    document.querySelector("#idle-minutes").value = "30";
    document.querySelector("#settings-form").requestSubmit();
    return true;
  })()`, { userGesture: true });
  await waitFor(() => control('document.querySelector("#saved").textContent === "已保存"'));
  const saved = await worker('chrome.storage.local.get("settings").then(({settings}) => ({autoSuspend: settings.autoSuspend, mode: settings.suspensionMode, idleMinutes: settings.idleMinutes}))');
  assert.deepEqual(saved, { autoSuspend: true, mode: "smart", idleMinutes: 30 });
  await worker(`(() => {
    globalThis.samplingProbe = { calls: [], hold: false };
    const execute = chrome.scripting.executeScript.bind(chrome.scripting);
    chrome.scripting.executeScript = (request) => {
      samplingProbe.calls.push(request.target.tabId);
      if (samplingProbe.hold && request.target.tabId === ${tabIds.live}) return new Promise(() => {});
      return execute(request);
    };
    return chrome.storage.local.get("settings").then(({settings}) => chrome.storage.local.set({ settings: { ...settings, autoSuspend: false, resourceSampling: true, resourceSamplingMode: "normal" } }))
      .then(() => chrome.storage.session.remove("heapScanState"));
  })()`);
  const send = (type) => control(`chrome.runtime.sendMessage({ type: ${JSON.stringify(type)} })`);
  const dashboard = await send("getDashboard");
  assert.ok(dashboard.tabs.some((tab) => tab.id === tabIds.frozen));
  await waitFor(() => worker(`chrome.storage.session.get("resourceSnapshots").then(data => Boolean(data.resourceSnapshots?.[${tabIds.live}]))`));
  assert.equal(await worker(`samplingProbe.calls.includes(${tabIds.frozen})`), false,
    "native frozen tabs must not receive injected sampling scripts");

  const { targetId: popupId } = await cdp.send("Target.createTarget", { url: `${extensionOrigin}/src/popup/popup.html` });
  const popup = await attach(popupId);
  await waitFor(() => popup('document.querySelector("#automation-state")?.textContent === "自动休眠已关闭"'));
  assert.ok(await popup('Number(document.querySelector("#open-count").textContent) > 0'));
  assert.ok(await popup('document.querySelector("#js-heap-usage").getBoundingClientRect().width > 0'),
    "memory total must be visible in the default popup view");
  const { targetId: resourceId } = await cdp.send("Target.createTarget", { url: `${extensionOrigin}/src/sidepanel/sidepanel.html#resources` });
  const resources = await attach(resourceId);
  await waitFor(() => resources('document.querySelector("#renderer-diagnostics")?.textContent.includes("浏览器已冻结")'));
  assert.ok(await resources('document.querySelector("#renderer-diagnostics").textContent.includes("最近采样")'),
    "cached per-page measurements must appear without another manual measurement");
  await worker("samplingProbe.hold = true");
  assert.equal((await send("getResourceDiagnostics")).ok, true, "a stalled sample must time out");
  assert.ok((await send("getDashboard")).tabs.length > 0);
  await worker("samplingProbe.hold = false");
  assert.equal((await send("getResourceDiagnostics")).ok, true, "later sampling must still finish");
  const state = await worker(`chrome.tabs.get(${tabIds.frozen}).then(tab => ({ frozen: tab.frozen, discarded: tab.discarded }))`);
  assert.deepEqual(state, { frozen: true, discarded: false });
  assert.equal(await worker(`samplingProbe.calls.includes(${tabIds.frozen})`), false);
  assert.equal(hits.get("/frozen"), 1, "sampling and popup refresh must not reload the frozen webpage");
  console.log(`Frozen sampling PASS: Edge ${browser.version()}, smart settings saved, native frozen page untouched, memory total and cached page rows visible, stalled sample times out, later diagnostics complete`);
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}

