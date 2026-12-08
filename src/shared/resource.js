import { domainForUrl } from "./policy.js";

export function buildCachedPageDiagnostics(tabs) {
  return tabs.filter((tab) => /^https?:\/\//.test(tab.url || "")).map((tab) => {
    const memory = tab.memory;
    const measured = !tab.incognito && Number.isFinite(memory?.usedJSHeapSize) && memory.usedJSHeapSize > 0;
    const measurementNote = tab.incognito ? "隐私窗口，不采样" : tab.suspended ? "已休眠，不实时采样"
      : tab.frozen ? measured ? "浏览器已冻结，显示最近采样" : "浏览器已冻结，本次不采样"
        : measured ? "最近采样" : "尚未采样";
    return { kind: "heap", listId: tab.id, processId: null, privateMemory: null,
      jsMemoryUsed: measured ? memory.usedJSHeapSize : null,
      jsMemoryAllocated: measured ? memory.totalJSHeapSize : null,
      sampledAt: measured ? memory.updatedAt : null, measurementNote, tabCount: 1,
      tabs: [{ id: tab.id, title: tab.title, domain: domainForUrl(tab.url) }] };
  }).sort((a, b) => (b.jsMemoryUsed || 0) - (a.jsMemoryUsed || 0));
}

export function summarizeHeapSnapshots(snapshots) {
  return Object.values(snapshots).reduce((summary, snapshot) => {
    const usage = Number(snapshot?.usedJSHeapSize);
    if (!Number.isFinite(usage) || usage <= 0) return summary;
    return {
      jsHeapUsage: summary.jsHeapUsage + usage,
      jsHeapMeasuredTabs: summary.jsHeapMeasuredTabs + 1,
      jsHeapUpdatedAt: Math.max(summary.jsHeapUpdatedAt, Number(snapshot.updatedAt || 0))
    };
  }, { jsHeapUsage: 0, jsHeapMeasuredTabs: 0, jsHeapUpdatedAt: 0 });
}

export function buildRendererDiagnostics(tabs, processIdByTab, processInfoById) {
  const byProcess = new Map();
  for (const tab of tabs) {
    const processId = processIdByTab.get(tab.id);
    const process = processInfoById[processId];
    if (!Number.isInteger(processId) || process?.type !== "renderer") continue;
    const current = byProcess.get(processId) || {
      processId,
      privateMemory: Number(process.privateMemory || 0),
      jsMemoryUsed: Number(process.jsMemoryUsed || 0),
      tabs: []
    };
    current.tabs.push({
      id: tab.id,
      title: tab.title || "Untitled tab",
      domain: domainForUrl(tab.url || "")
    });
    byProcess.set(processId, current);
  }
  return [...byProcess.values()]
    .map((renderer) => ({ ...renderer, tabCount: renderer.tabs.length }))
    .sort((left, right) => right.privateMemory - left.privateMemory);
}

export function buildHeapDiagnostics(tabs, heapByTab) {
  return tabs
    .map((tab) => {
      const heap = heapByTab.get(tab.id);
      if (!heap || !Number.isFinite(heap.usedJSHeapSize)) return null;
      return {
        kind: "heap",
        processId: null,
        privateMemory: 0,
        jsMemoryUsed: Number(heap.usedJSHeapSize),
        jsMemoryAllocated: Number(heap.totalJSHeapSize || 0),
        tabCount: 1,
        tabs: [{
          id: tab.id,
          title: tab.title || "Untitled tab",
          domain: domainForUrl(tab.url || "")
        }]
      };
    })
    .filter(Boolean)
    .sort((left, right) => right.jsMemoryUsed - left.jsMemoryUsed);
}
