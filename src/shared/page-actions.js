import { escapeHtml } from "./html.js";
import { suspensionReasonText } from "./policy.js";

export function pageAction(tab) {
  if (!tab) return { disabled: true, label: "休眠", reason: "页面不可用" };
  if (tab.suspended) return { action: "restore", label: "恢复", disabled: false };
  const reason = !/^https?:\/\//.test(tab.url || "") ? "浏览器内部页面无法休眠"
    : tab.incognito ? "隐私窗口不保存休眠记录" : tab.temporarilyProtected ? "请先解除临时保护"
      : tab.loading || tab.reason === "Still loading" ? "请等待页面加载完成" : tab.unloaded ? "页面尚未加载" : "";
  return { action: "suspend", label: tab.active ? "休眠此页" : "休眠", disabled: Boolean(reason), reason };
}

export function pageActionButton(tab, { label } = {}) {
  const action = pageAction(tab);
  return `<button class="action-button page-action-button" type="button" data-page-action="${action.action || "suspend"}" data-page-tab="${tab?.id || ""}" data-page-url="${escapeHtml(tab?.url || "")}" title="${escapeHtml(action.reason || action.label)}" ${action.disabled ? "disabled" : ""}>${escapeHtml(label || action.label)}</button>`;
}

export function createPageActions({ getDashboard, refresh, feedback }) {
  const dialog = document.createElement("dialog");
  dialog.className = "page-action-dialog";
  dialog.innerHTML = `<h2>确认休眠此页面</h2><p data-page-title></p><p data-page-warning></p><div class="saved-actions"><button type="button" data-page-cancel>取消</button><button type="button" data-page-confirm>确认休眠</button></div>`;
  document.body.append(dialog);
  let finish;
  const settle = (value) => { const done = finish; finish = null; if (dialog.open) dialog.close(); done?.(value); };
  dialog.querySelector("[data-page-cancel]").addEventListener("click", () => settle(false));
  dialog.querySelector("[data-page-confirm]").addEventListener("click", () => settle(true));
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); settle(false); });
  function confirm(tab) {
    if (finish) return Promise.resolve(false);
    dialog.querySelector("[data-page-title]").textContent = tab.title || tab.domain || "所选页面";
    dialog.querySelector("[data-page-warning]").textContent = "页面会被卸载，未保存的修改可能丢失。"
      + (tab.active ? "当前页会转为本地休眠页，之后可点击恢复。" : "之后可在页面列表恢复。");
    return new Promise((resolve) => { finish = resolve; try { dialog.showModal(); } catch { finish = null; resolve(false); } });
  }
  async function perform(tab, action = "suspend") {
    if (action === "restore") return chrome.runtime.sendMessage(tab.recordId
      ? { type: "restoreRecord", recordId: tab.recordId } : { type: "restoreTab", tabId: tab.id });
    const availability = pageAction(tab);
    if (availability.disabled) return { ok: false, reason: availability.reason };
    const needsConfirmation = tab.active || tab.status === "protected";
    if (needsConfirmation && !await confirm(tab)) return { ok: false, cancelled: true };
    return chrome.runtime.sendMessage({ type: "directSuspendTab", tabId: tab.id, expectedUrl: tab.url,
      expectedDocumentVersion: tab.documentVersion, allowActive: tab.active === true, confirmed: needsConfirmation });
  }
  document.body.addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-page-action]");
    if (!button || button.disabled) return;
    button.disabled = true;
    try {
      const tab = getDashboard()?.tabs.find((item) => item.id === Number(button.dataset.pageTab));
      if (!tab || tab.url !== button.dataset.pageUrl) throw new Error("页面已变化，请刷新后重新选择");
      const result = await perform({ ...tab }, button.dataset.pageAction);
      if (result.cancelled) return;
      feedback(result.ok ? "页面操作已完成" : suspensionReasonText(result.reason) || "页面操作未完成", !result.ok);
      await refresh();
    } catch (error) { feedback(error.message || "页面已切换，请查看休眠页确认结果", true); }
    finally { button.disabled = false; }
  });
  return { perform, button: pageActionButton };
}
