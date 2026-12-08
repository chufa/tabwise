import test from "node:test";
import assert from "node:assert/strict";
import { createPageProtection } from "../src/background/page-protection.js";

function fixture(tabs, execute = async () => []) {
  const calls = [], states = {};
  globalThis.chrome = { tabs: { query: async () => tabs, get: async (id) => tabs.find((tab) => tab.id === id) },
    scripting: { executeScript: (request) => { calls.push(request.target.tabId); return execute(request); } } };
  return { calls, states, protection: createPageProtection({ getSettings: async () => ({ suspensionMode: "smart" }),
    getProtectionStates: async () => states, timeoutMs: 30 }) };
}
const tab = (id, extra = {}) => ({ id, url: `https://protection.test/${id}`, status: "complete", ...extra });

test("initial protection leaves frozen, discarded, private and loading webpages untouched", async () => {
  const { calls, protection } = fixture([tab(1), tab(2, { frozen: true }), tab(3, { discarded: true }),
    tab(4, { incognito: true }), tab(5, { status: "loading" })]);
  await protection.initialize();
  assert.deepEqual(calls, [1]);
});

test("a skipped webpage is probed after thawing and current protection is reused", async () => {
  const tabs = [tab(1, { frozen: true })];
  const { calls, states, protection } = fixture(tabs);
  await protection.initialize();
  assert.deepEqual(calls, []);
  tabs[0].frozen = false;
  await protection.ensure(1);
  assert.deepEqual(calls, [1]);
  states[1] = { ready: true, dirty: true, url: tabs[0].url };
  await protection.ensure(1);
  assert.deepEqual(calls, [1], "dirty protection must not be reset by another activation");
});

test("simultaneous activations share one injection and a timeout permits later retry", async () => {
  let held = true;
  const { calls, protection } = fixture([tab(1)], () => held ? new Promise(() => {}) : Promise.resolve([]));
  await Promise.all([protection.ensure(1), protection.ensure(1)]);
  assert.deepEqual(calls, [1]);
  held = false;
  await protection.ensure(1);
  assert.deepEqual(calls, [1, 1]);
});
