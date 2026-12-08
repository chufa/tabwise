import { isSuspendableUrl } from "../shared/policy.js";
import { mapConcurrent } from "../shared/scanning.js";

const canProbe = (tab) => tab?.id && !tab.incognito && isSuspendableUrl(tab.url)
  && !tab.frozen && !tab.discarded && !tab.pendingUrl && tab.status !== "loading";

export function createPageProtection({ getSettings, getProtectionStates, timeoutMs = 1500 }) {
  const pending = new Map();
  function ensure(tabId, force = false) {
    if (pending.has(tabId)) return pending.get(tabId);
    const task = (async () => {
      if ((await getSettings()).suspensionMode !== "smart") return;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!canProbe(tab)) return;
      const state = (await getProtectionStates())[tabId];
      if (!force && state?.ready && state.url === tab.url) return;
      let timer;
      try {
        await Promise.race([
          chrome.scripting.executeScript({ target: { tabId }, files: ["src/content/protection.js"] }),
          new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); })
        ]);
      } catch {
        // Navigation or revoked permissions leave protection unknown.
      } finally { clearTimeout(timer); }
    })();
    pending.set(tabId, task);
    const clear = () => { if (pending.get(tabId) === task) pending.delete(tabId); };
    task.then(clear, clear);
    return task;
  }
  return {
    ensure,
    async initialize() {
      const tabs = await chrome.tabs.query({});
      await mapConcurrent(tabs.filter(canProbe), 4, (tab) => ensure(tab.id, true));
    }
  };
}
