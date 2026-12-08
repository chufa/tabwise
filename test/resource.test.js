import test from "node:test";
import assert from "node:assert/strict";
import { buildHeapDiagnostics, buildRendererDiagnostics, buildCachedPageDiagnostics, summarizeHeapSnapshots } from "../src/shared/resource.js";

test("groups tabs that share a renderer without double counting memory", () => {
  const diagnostics = buildRendererDiagnostics(
    [
      { id: 1, title: "Alpha", url: "https://example.com/a" },
      { id: 2, title: "Beta", url: "https://example.com/b" },
      { id: 3, title: "Gamma", url: "https://other.test/c" }
    ],
    new Map([[1, 101], [2, 101], [3, 202]]),
    {
      101: { type: "renderer", privateMemory: 300_000_000, jsMemoryUsed: 12_000_000 },
      202: { type: "renderer", privateMemory: 500_000_000, jsMemoryUsed: 20_000_000 }
    }
  );

  assert.equal(diagnostics.length, 2);
  assert.equal(diagnostics[0].processId, 202);
  assert.equal(diagnostics[0].tabCount, 1);
  assert.equal(diagnostics[1].processId, 101);
  assert.equal(diagnostics[1].tabCount, 2);
  assert.deepEqual(diagnostics[1].tabs.map((tab) => tab.title), ["Alpha", "Beta"]);
});

test("ignores tabs without a measurable renderer", () => {
  const diagnostics = buildRendererDiagnostics(
    [{ id: 1, title: "Chrome settings", url: "chrome://settings" }],
    new Map(),
    {}
  );
  assert.deepEqual(diagnostics, []);
});

test("lists stable-browser JavaScript heap measurements per webpage", () => {
  const diagnostics = buildHeapDiagnostics(
    [
      { id: 1, title: "Alpha", url: "https://example.com/a" },
      { id: 2, title: "Beta", url: "https://other.test/b" }
    ],
    new Map([
      [1, { usedJSHeapSize: 8_000_000, totalJSHeapSize: 12_000_000 }],
      [2, { usedJSHeapSize: 16_000_000, totalJSHeapSize: 24_000_000 }]
    ])
  );

  assert.equal(diagnostics[0].kind, "heap");
  assert.equal(diagnostics[0].tabs[0].title, "Beta");
  assert.equal(diagnostics[0].jsMemoryUsed, 16_000_000);
  assert.equal(diagnostics[0].privateMemory, 0);
});

test("summarizes measured JS heap without including stale or invalid snapshots", () => {
  const summary = summarizeHeapSnapshots({
    1: { usedJSHeapSize: 8_000_000, updatedAt: 300 },
    2: { usedJSHeapSize: 16_000_000, updatedAt: 500 },
    3: { usedJSHeapSize: 0, updatedAt: 600 },
    4: { usedJSHeapSize: "unknown", updatedAt: 700 }
  });

  assert.deepEqual(summary, {
    jsHeapUsage: 24_000_000,
    jsHeapMeasuredTabs: 2,
    jsHeapUpdatedAt: 500
  });
});

test("cached page resources keep missing measurements unknown and explain frozen or suspended pages", () => {
  const rows = buildCachedPageDiagnostics([
    { id: 1, title: "Measured", url: "https://cache.test/1", memory: { usedJSHeapSize: 8000, totalJSHeapSize: 16000, updatedAt: 10 } },
    { id: 2, url: "https://cache.test/2", frozen: true },
    { id: 3, url: "https://cache.test/3", suspended: true },
    { id: 4, url: "https://cache.test/4" },
    { id: 5, url: "edge://settings" },
    { id: 6, url: "https://cache.test/private", incognito: true, memory: { usedJSHeapSize: 9000 } }
  ]);
  assert.equal(rows.length, 5);
  assert.equal(rows[0].jsMemoryUsed, 8000);
  assert.equal(rows[1].jsMemoryUsed, null);
  assert.match(rows[1].measurementNote, /冻结/);
  assert.match(rows[2].measurementNote, /休眠/);
  assert.match(rows[3].measurementNote, /未采样/);
  assert.equal(rows[4].jsMemoryUsed, null);
  assert.match(rows[4].measurementNote, /隐私窗口/);
  assert.ok(rows.every((row) => row.privateMemory === null && row.cpu === undefined));
});
