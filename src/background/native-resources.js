export const NATIVE_RESOURCE_HOST = "dev.tabwise.resources";
const PERMISSION = { permissions: ["nativeMessaging"] };
const KEY = "browserResourceStats";

export function validateBrowserStats(value) {
  const counts = ["browserPid", "processCount", "sampledProcessCount", "cpuProcessCount", "logicalCpus", "sampleWindowMs"];
  if (value?.ok !== true || value.schemaVersion !== 1 || counts.some((key) => !Number.isSafeInteger(value[key]) || value[key] < 0)
    || !value.browserPid || !value.processCount || !value.logicalCpus || value.logicalCpus > 1024
    || value.sampledProcessCount > value.processCount || value.cpuProcessCount > value.processCount
    || value.cpuProcessCount === 0 && value.cpuPercent !== null
    || value.sampledProcessCount === 0 && value.memoryFootprintBytes !== null
    || !Number.isFinite(value.measuredAt) || value.measuredAt <= 0
    || value.cpuPercent !== null && (!Number.isFinite(value.cpuPercent) || value.cpuPercent < 0 || value.cpuPercent > value.logicalCpus * 120)
    || value.memoryFootprintBytes !== null && (!Number.isSafeInteger(value.memoryFootprintBytes) || value.memoryFootprintBytes < 0)) {
    throw new Error("本机资源数据格式无效");
  }
  return Object.fromEntries(["schemaVersion", ...counts, "measuredAt", "cpuPercent", "memoryFootprintBytes"].map((key) => [key, value[key]]));
}

export function createNativeResources({ getSettings, changeSettings, timeoutMs = 5000 }) {
  let pending, generation = 0;
  async function snapshot() {
    if (!(await getSettings()).browserStatsEnabled) return { state: "disabled" };
    if (!await chrome.permissions.contains(PERMISSION)) return { state: "permission", reason: "请启用本机资源统计权限" };
    const { [KEY]: cache } = await chrome.storage.session.get(KEY);
    return cache || { state: pending ? "loading" : "empty" };
  }
  async function refresh(force = false) {
    if (pending) return pending;
    pending = (async () => {
      const current = await snapshot();
      if (["disabled", "permission"].includes(current.state) || !force && Date.now() - (current.updatedAt || 0) < 5000) return current;
      const selected = generation;
      let timer, result;
      try {
        const response = await Promise.race([
          chrome.runtime.sendNativeMessage(NATIVE_RESOURCE_HOST, { schemaVersion: 1, type: "sample" }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), timeoutMs); })
        ]);
        if (response?.ok !== true) throw new Error(response?.code || "host_unavailable");
        result = { state: "ready", stats: validateBrowserStats(response), updatedAt: Date.now() };
      } catch (error) {
        const text = String(error?.message || "");
        const code = /forbidden|blocked|not allowed/i.test(text) ? "host_blocked"
          : /not found|not registered|specified native messaging host/i.test(text) ? "host_missing"
            : text === "timeout" ? "timeout" : "host_unavailable";
        result = { state: "error", code, updatedAt: Date.now(), reason: {
          host_blocked: "本机适配器被浏览器权限或管理策略阻止", host_missing: "请先安装 TabWise 本机资源适配器",
          timeout: "本机资源读取超时，请稍后更新", host_unavailable: "无法读取 Edge 本机资源，请检查适配器"
        }[code] };
      } finally { clearTimeout(timer); }
      if (selected !== generation || !(await getSettings()).browserStatsEnabled || !await chrome.permissions.contains(PERMISSION)) return snapshot();
      await chrome.storage.session.set({ [KEY]: result });
      return result;
    })();
    try { return await pending; } finally { pending = null; }
  }
  return { snapshot, refresh,
    async setEnabled(enabled) {
      if (enabled && !await chrome.permissions.contains(PERMISSION)) return { state: "permission", reason: "请先允许本机应用通信" };
      generation++;
      await changeSettings((settings) => ({ ...settings, browserStatsEnabled: enabled === true }));
      await chrome.storage.session.remove(KEY);
      return enabled ? refresh(true) : snapshot();
    },
    async revoked() { generation++; await chrome.storage.session.remove(KEY); }
  };
}
