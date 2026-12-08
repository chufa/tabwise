import test from "node:test";
import assert from "node:assert/strict";
import { createResources } from "../src/background/resources.js";

const page = (id, changes = {}) => ({ id, url: `https://sampling.test/${id}`, status: "complete", ...changes });
const heap = (usedJSHeapSize) => [{ result: { usedJSHeapSize, totalJSHeapSize: usedJSHeapSize * 2 } }];
function fixture(tabs, execute = async ({ target }) => heap(target.tabId * 100)) {
  const stores = { local: { settings: { resourceSampling: true, resourceSamplingMode: "normal" } }, session: {} };
  const calls = [];
  const area = (name) => ({
    async get(key) { return typeof key === "string" ? { [key]: structuredClone(stores[name][key]) } : structuredClone(stores[name]); },
    async set(values) { Object.assign(stores[name], structuredClone(values)); }
  });
  globalThis.chrome = {
    permissions: { contains: async () => true },
    storage: { local: area("local"), session: area("session") },
    tabs: { query: async () => structuredClone(tabs), get: async (id) => structuredClone(tabs.find((tab) => tab.id === id)) },
    scripting: { executeScript: (request) => { calls.push(request.target.tabId); return execute(request); } }
  };
  return { stores, calls, resources: createResources({ sampleTimeoutMs: 30 }) };
}
async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("resource queue did not finish")), 500);
    })]);
  } finally { clearTimeout(timer); }
}

test("background and explicit sampling leave frozen, discarded, private and loading pages alone", async () => {
  const { resources, calls, stores } = fixture([page(1), page(2, { frozen: true }), page(3, { discarded: true }),
    page(4, { incognito: true }), page(5, { status: "loading" }), page(6, { url: "edge://settings" })]);
  await resources.refresh(true);
  assert.deepEqual(calls, [1]);
  assert.deepEqual(Object.keys(stores.session.resourceSnapshots), ["1"]);
  calls.length = 0;
  const diagnostics = await resources.diagnostics();
  assert.deepEqual(calls, [1]);
  assert.equal(diagnostics.renderers.length, 1);
});

test("a page frozen after the initial query is skipped before injection", async () => {
  const tabs = [page(1), page(2)];
  const { resources, calls, stores } = fixture(tabs);
  chrome.tabs.get = async (id) => page(id, { frozen: id === 1 });
  await resources.refresh(true);
  assert.deepEqual(calls, [2]);
  assert.equal(stores.session.resourceSnapshots[1], undefined);
  assert.equal(stores.session.resourceSnapshots[2].usedJSHeapSize, 200);
});

test("a stalled sample releases the queue and a late answer cannot overwrite a newer sample", async () => {
  let release;
  let stalled = true;
  const held = new Promise((resolve) => { release = resolve; });
  const { resources, stores } = fixture([page(1), page(2)], ({ target }) =>
    target.tabId === 1 && stalled ? held : Promise.resolve(heap(target.tabId === 1 ? 333 : 200)));
  const first = resources.refresh(true);
  const invalidated = resources.invalidate(1);
  try {
    await bounded(Promise.all([first, invalidated]));
    assert.equal(stores.session.resourceSnapshots[1], undefined);
    assert.equal(stores.session.resourceSnapshots[2].usedJSHeapSize, 200);
    stalled = false;
    await bounded(resources.refresh(true));
    assert.equal(stores.session.resourceSnapshots[1].usedJSHeapSize, 333);
    release(heap(999));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stores.session.resourceSnapshots[1].usedJSHeapSize, 333);
  } finally {
    release([]);
    await Promise.allSettled([first, invalidated]);
  }
});

test("a navigation during sampling discards that result while retaining other pages", async () => {
  const tabs = [page(1), page(2)];
  const { resources, stores } = fixture(tabs, async ({ target }) => {
    if (target.tabId === 1) tabs[0].url = "https://sampling.test/new-document";
    return heap(target.tabId * 100);
  });
  await resources.refresh(true);
  assert.equal(stores.session.resourceSnapshots[1], undefined);
  assert.equal(stores.session.resourceSnapshots[2].usedJSHeapSize, 200);
});
