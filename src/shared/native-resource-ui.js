export function createNativeResourceUI(root, refresh, feedback) {
  root.innerHTML = `<div class="native-resource-values"><div><span>浏览器 CPU</span><strong data-native-cpu>--</strong></div><div><span>进程内存足迹合计</span><strong data-native-memory>--</strong></div></div><p class="hint" data-native-status>启用本机只读适配器以读取 Edge 总体资源。</p><div class="saved-actions"><button type="button" data-native-action="enable">启用浏览器统计</button><button type="button" data-native-action="update" hidden>更新浏览器统计</button><button type="button" data-native-action="disable" hidden>关闭统计</button></div>`;
  let enabled = false;
  function render(value = { state: "disabled" }) {
    enabled = !["disabled", "permission"].includes(value.state);
    root.querySelector('[data-native-action="enable"]').hidden = enabled;
    root.querySelector('[data-native-action="update"]').hidden = !enabled;
    root.querySelector('[data-native-action="disable"]').hidden = !enabled;
    const stats = value.stats;
    root.querySelector("[data-native-cpu]").textContent = stats?.cpuPercent == null ? "--" : `${stats.cpuPercent.toFixed(1)}%`;
    const bytes = stats?.memoryFootprintBytes;
    root.querySelector("[data-native-memory]").textContent = bytes == null ? "--" : bytes >= 1024 ** 3
      ? `${(bytes / 1024 ** 3).toFixed(2)} GiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
    root.querySelector("[data-native-status]").textContent = stats
      ? `本机采样 · CPU ${stats.cpuProcessCount}/${stats.processCount}、内存 ${stats.sampledProcessCount}/${stats.processCount} 个进程 · ${new Date(stats.measuredAt).toLocaleTimeString()}。CPU 单核满载为 100%；仅合计已测进程，非页面 JS 堆。`
      : value.reason || ({ disabled: "需要本机只读适配器；不读取页面内容、网址或 Cookie。", loading: "正在读取本机 Edge 资源…", empty: "点击更新读取浏览器资源。" }[value.state] || "本机资源未提供");
  }
  root.addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-native-action]");
    if (!button) return;
    button.disabled = true;
    try {
      if (button.dataset.nativeAction === "enable" && !await chrome.permissions.request({ permissions: ["nativeMessaging"] })) {
        feedback("未授予本机应用通信权限", true); return;
      }
      const result = await chrome.runtime.sendMessage(button.dataset.nativeAction === "update"
        ? { type: "getBrowserResourceStats", force: true }
        : { type: "setBrowserStatsEnabled", enabled: button.dataset.nativeAction === "enable" });
      render(result);
      if (button.dataset.nativeAction === "disable") await chrome.permissions.remove({ permissions: ["nativeMessaging"] });
      if (result.state === "error" || result.reason) feedback(result.reason, result.state !== "ready");
      await refresh();
    } catch { feedback("无法读取本机资源，请检查适配器与权限", true); }
    finally { button.disabled = false; }
  });
  return { render, get enabled() { return enabled; } };
}
