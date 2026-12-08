import test from "node:test";
import assert from "node:assert/strict";
import { createNativeResources, validateBrowserStats } from "../src/background/native-resources.js";

const stats = () => ({ ok: true, schemaVersion: 1, browserPid: 42, processCount: 3, sampledProcessCount: 3,
  cpuProcessCount: 3, logicalCpus: 8, sampleWindowMs: 250, measuredAt: Date.now(), cpuPercent: 12.3, memoryFootprintBytes: 4096 });
function fixture(send = async () => stats()) {
  let settings = { browserStatsEnabled: true }, permission = true;
  const store = {}, calls = [];
  globalThis.chrome = { permissions: { contains: async () => permission },
    runtime: { sendNativeMessage: (...args) => { calls.push(args); return send(...args); } },
    storage: { session: { get: async (key) => ({ [key]: store[key] }), set: async (value) => Object.assign(store, value), remove: async (key) => { delete store[key]; } } } };
  return { calls, store, resources: createNativeResources({ getSettings: async () => settings,
    changeSettings: async (change) => { settings = change(settings); }, timeoutMs: 30 }),
    permission: (value) => { permission = value; } };
}

test("native stats schema keeps missing data unavailable and rejects invalid measurements", () => {
  assert.equal(validateBrowserStats(stats()).cpuPercent, 12.3);
  for (const change of [{ cpuPercent: "12" }, { memoryFootprintBytes: -1 }, { cpuProcessCount: 0 }, { schemaVersion: 2 }]) {
    assert.throws(() => validateBrowserStats({ ...stats(), ...change }));
  }
  assert.equal(validateBrowserStats({ ...stats(), sampledProcessCount: 0, cpuProcessCount: 0,
    cpuPercent: null, memoryFootprintBytes: null }).cpuPercent, null);
});

test("stats are cached and only the fixed sample request is sent", async () => {
  const { resources, calls } = fixture();
  assert.equal((await resources.refresh()).state, "ready");
  assert.equal((await resources.refresh()).state, "ready");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1], { schemaVersion: 1, type: "sample" });
});

test("permission removal and disabling prevent collection and late cache writes", async () => {
  let release;
  const f = fixture(() => new Promise((resolve) => { release = resolve; }));
  const pending = f.resources.refresh();
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  await f.resources.setEnabled(false);
  release(stats());
  assert.equal((await pending).state, "disabled");
  assert.equal(f.store.browserResourceStats, undefined);
  f.permission(false);
  assert.equal((await f.resources.setEnabled(true)).state, "permission");
  assert.equal(f.calls.length, 1);
});

test("a stalled native host times out and permits a later update", async () => {
  let stalled = true;
  const f = fixture(() => stalled ? new Promise(() => {}) : Promise.resolve(stats()));
  assert.equal((await f.resources.refresh()).state, "error");
  stalled = false;
  assert.equal((await f.resources.refresh(true)).state, "ready");
});
