import test from "node:test";
import assert from "node:assert/strict";

const stores = { local: {}, session: {} };
const area = (name) => ({
  async get(keys) {
    const source = stores[name];
    if (typeof keys === "string") return { [keys]: structuredClone(source[keys]) };
    if (Array.isArray(keys)) return Object.fromEntries(keys.map((key) => [key, structuredClone(source[key])]));
    return structuredClone(source);
  },
  async set(values) { Object.assign(stores[name], structuredClone(values)); },
  async remove(key) { delete stores[name][key]; }
});
const events = [];
const event = () => {
  const listeners = new Set();
  const value = { addListener: (listener) => listeners.add(listener), removeListener: (listener) => listeners.delete(listener),
    clear: () => listeners.clear(), emit: (...args) => [...listeners].map((listener) => listener(...args)) };
  events.push(value);
  return value;
};
const resetEvents = () => events.forEach((value) => value.clear());
const tabs = [{ id: 1, url: "https://example.test/a", status: "complete", windowId: 1, lastAccessed: Date.now() }];
globalThis.chrome = {
  storage: { local: area("local"), session: area("session") },
  runtime: { id: "fixture", getURL: (path) => `chrome-extension://fixture/${path}`, onInstalled: event(), onStartup: event(), onConnect: event(), onMessage: event() },
  alarms: { onAlarm: event(), get: async () => null, clear: async () => {}, create: async () => {} },
  commands: { onCommand: event() },
  omnibox: { onInputChanged: event(), onInputEntered: event(), setDefaultSuggestion: async () => {} },
  permissions: { contains: async () => true, onAdded: event(), onRemoved: event() },
  history: { search: async () => [], getVisits: async () => [], onVisited: event(), onVisitRemoved: event() },
  windows: { getLastFocused: async () => ({ id: 1 }), update: async () => ({}) },
  tabs: {
    onActivated: event(), onDetached: event(), onRemoved: event(), onUpdated: event(),
    onCreated: event(), onMoved: event(), onAttached: event(),
    query: async () => structuredClone(tabs),
    get: async (id) => { const tab = tabs.find((item) => item.id === id); if (!tab) throw new Error("closed"); return structuredClone(tab); },
    update: async (id, changes) => { const tab = tabs.find((item) => item.id === id); Object.assign(tab, changes); return structuredClone(tab); },
    create: async ({ url, windowId = 1 }) => {
      const tab = { id: Math.max(0, ...tabs.map((item) => item.id)) + 1, url, windowId, active: false, status: "complete" };
      tabs.push(tab); return structuredClone(tab);
    }
  },
  scripting: { getRegisteredContentScripts: async () => [], registerContentScripts: async () => {}, unregisterContentScripts: async () => {}, executeScript: async () => [] },
  tabGroups: { onUpdated: event(), onCreated: event(), onRemoved: event(), query: async () => [] }
};
chrome.storage.local.getBytesInUse = async () => 0;

const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
function report(state) {
  return new Promise((resolve) => chrome.runtime.onMessage.emit({ type: "pageProtection", state },
    { documentId: "document", tab: structuredClone(tabs[0]) }, resolve));
}

await import("../src/background/service-worker.js");
await settle();

test("protection reports are mirrored to local storage", async () => {
  const state = { ready: true, dirty: false, upload: false, media: false, url: tabs[0].url };
  assert.deepEqual(await report(state), { ok: true });
  assert.equal(stores.session.pageProtectionStates["1"].ready, true);
  assert.equal(stores.local.pageProtectionStatesPersisted["1"].ready, true);
  await report({ ...state, dirty: true });
  assert.equal(stores.local.pageProtectionStatesPersisted["1"].dirty, true);
});

test("an extension reload restores verified states for still-open tabs", async () => {
  stores.session = {};
  resetEvents();
  await import("../src/background/service-worker.js?reload=1");
  await settle();
  assert.equal(stores.session.pageProtectionStates["1"].dirty, true);
});

test("navigation removes both session and persisted protection state", async () => {
  const next = { ...tabs[0], url: "https://example.test/b" };
  tabs[0] = next;
  chrome.tabs.onUpdated.emit(1, { url: next.url }, structuredClone(next));
  await settle();
  assert.equal(stores.session.pageProtectionStates?.["1"], undefined);
  assert.equal(stores.local.pageProtectionStatesPersisted?.["1"], undefined);
});

test("browser startup drops persisted states from the previous session", async () => {
  await report({ ready: true, dirty: false, upload: false, media: false, url: tabs[0].url });
  assert.ok(stores.local.pageProtectionStatesPersisted["1"]);
  chrome.runtime.onStartup.emit();
  await settle();
  assert.equal(stores.local.pageProtectionStatesPersisted, undefined);
  assert.equal(stores.session.pageProtectionStates, undefined);
});
