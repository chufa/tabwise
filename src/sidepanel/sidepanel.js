import { escapeHtml, highlightMatch } from "../shared/html.js";
import { suspensionReasonText } from "../shared/policy.js";
import { AI_COMMAND_EXAMPLES, parseAiCommand } from "../shared/ai-command.js";
import { createRestoreUI, createWorkspaceUI } from "../shared/workspace-ui.js";
import { createRefresh, connectLiveUI, updateHTML } from "../shared/live-ui.js";
import { createSessionUI } from "../shared/session-ui.js";
import { createTaskUI } from "../shared/task-ui.js";
import { createBudgetUI } from "../shared/budget-ui.js";
import { createPagedList } from "../shared/paged-ui.js";
import { createBatchUI } from "../shared/batch-ui.js";
import { createPalette } from "../shared/palette.js";
import { createContextUI } from "./context-ui.js";
import { createNavigation, revealElement } from "../shared/navigation.js";
import { createFeedback } from "../shared/feedback.js";
import { buildCachedPageDiagnostics } from "../shared/resource.js";
import { createPageActions, pageActionButton } from "../shared/page-actions.js";
import { createNativeResourceUI } from "../shared/native-resource-ui.js";

const $ = (selector) => document.querySelector(selector);
const feedbackUI = createFeedback($("#feedback"));
const initialHash = location.hash.slice(1);
const mainNavigation = createNavigation(document.body, { hash: true });
createNavigation(document.querySelector('[data-navigation="pages"]'));
const moreNavigation = createNavigation(document.querySelector('[data-navigation="more"]'));
if (["hub", "tasks", "resources", "history"].includes(initialHash)) {
  mainNavigation.select("more");
  moreNavigation.select(initialHash);
}
let searchTimer;
let searchVersion = 0;
let searchPage = 0;
let historyEnabled = false;
let historyBusy = false;
let bookmarkEnabled = false;
let bookmarkBusy = false;
const SEARCH_PAGE_SIZE = 30;
let searchPresets = [];
let contextTasks = [];
let searchResults = [];
let selectedResultIndex = -1;
let historyPolicyDirty = false;
let dashboard;
let aiPrepared;
let aiVersion = 0;
let aiBusy = false;
let aiWorkspaces = [];
let aiController;
let aiSession;
let aiPort;
let aiSelection;
let aiChosen = [];
let diagnosticList;
let diagnosticMode = "heap";
const loadDashboard = createRefresh(refreshDashboard);
const pageActions = createPageActions({ getDashboard: () => dashboard, refresh: loadDashboard, feedback: setFeedback });
const nativeUI = createNativeResourceUI($("#browser-resources"), loadDashboard, setFeedback);
const restoreUI = createRestoreUI($("#restore-preview"), setFeedback, loadDashboard);
const workspaceUI = createWorkspaceUI($("#workspace-manager"), restoreUI, setFeedback, loadDashboard);
const sessionUI = createSessionUI($("#session-tools"), restoreUI, setFeedback, loadDashboard);
const taskUI = createTaskUI($("#restore-tasks"), setFeedback, loadDashboard);
const budgetUI = createBudgetUI($("#resource-budget"), setFeedback, loadDashboard);
const batchUI = createBatchUI(setFeedback, loadDashboard);
const contextUI = createContextUI($("#context-memory"), { restoreUI, createLocalModel });
createPalette({ feedback: setFeedback, refresh: loadDashboard, restoreUI, batchUI, getDashboard: () => dashboard, saveButton: $("#save-workspace") });

let homeSearchResults = [];
updateHTML($("#ai-command-examples"), AI_COMMAND_EXAMPLES.map((text) => `<button type="button" class="command-example" data-command-example="${escapeHtml(text)}">${escapeHtml(text)}</button>`).join(""));

function homeDialog({ title, detail = "", value = null, confirmLabel = "确认" }) {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "page-action-dialog";
    dialog.innerHTML = `<h2>${escapeHtml(title)}</h2>${detail ? `<p>${escapeHtml(detail)}</p>` : ""}
      ${value === null ? "" : `<label>名称<input data-dialog-input maxlength="80" value="${escapeHtml(value)}"></label>`}
      <div class="saved-actions"><button type="button" data-dialog-cancel>取消</button><button type="button" class="primary-button" data-dialog-confirm>${escapeHtml(confirmLabel)}</button></div>`;
    document.body.append(dialog);
    const finish = (result) => { dialog.close(); dialog.remove(); resolve(result); };
    dialog.querySelector("[data-dialog-cancel]").addEventListener("click", () => finish(null));
    dialog.querySelector("[data-dialog-confirm]").addEventListener("click", () => finish(value === null ? true : dialog.querySelector("[data-dialog-input]").value));
    dialog.addEventListener("cancel", (event) => { event.preventDefault(); finish(null); });
    dialog.showModal();
    const input = dialog.querySelector("[data-dialog-input]");
    if (input) { input.focus(); input.select(); }
  });
}

function activeWindowTabs() {
  const windowId = dashboard?.tabs.find((tab) => tab.active)?.windowId;
  return (dashboard?.tabs || []).filter((tab) => tab.windowId === windowId);
}

function activeWindowCandidates() {
  const ids = new Set(activeWindowTabs().map((tab) => tab.id));
  return (dashboard?.candidates || []).filter((candidate) => ids.has(candidate.tabId));
}

async function suspendFrozenFromHome() {
  const tabs = activeWindowTabs().filter((tab) => tab.frozen && !tab.suspended);
  if (!tabs.length) { setFeedback("当前窗口没有已冻结的网页。"); return; }
  if (!await homeDialog({
    title: `接管 ${tabs.length} 个已冻结页面`,
    detail: "这些页面已被浏览器冻结，无法检查未保存内容；休眠会卸载页面，之后可点击休眠页恢复网址。",
    confirmLabel: "确认休眠"
  })) return;
  let done = 0, failed = 0;
  for (const tab of tabs) {
    const result = await chrome.runtime.sendMessage({ type: "directSuspendTab", tabId: tab.id });
    if (result?.ok) done++; else failed++;
  }
  setFeedback(`已接管 ${done} 个冻结页面${failed ? `，${failed} 个未完成` : ""}。`);
  await loadDashboard();
}

async function suspendIdleFromHome() {
  const candidates = activeWindowCandidates();
  if (!candidates.length) {
    const tabs = activeWindowTabs();
    if (!tabs.length) { setFeedback("当前窗口没有可休眠的网页。"); return; }
    const tab = tabs.find((item) => item.active) || tabs[0];
    const reason = tab.status === "protected" ? suspensionReasonText(tab.reason) : "";
    const idleMinutes = Math.max(0, Math.floor((Date.now() - Number(tab.lastActivity || tab.lastAccessed || 0)) / 60_000));
    const threshold = Number(tab.idleMinutes || dashboard?.settings?.idleMinutes || 0);
    if (tab.active) setFeedback("当前页正在使用，不能自动休眠；可以点页面上的“休眠此页”并确认。");
    else if (reason) setFeedback(`暂不能自动休眠：${reason}。`);
    else if (threshold && idleMinutes < threshold) setFeedback(`页面刚活动过（已闲置 ${idleMinutes} 分钟），未达到 ${threshold} 分钟阈值。`);
    else setFeedback("当前没有可安全休眠的页面。");
    return;
  }
  if (!await homeDialog({ title: `休眠 ${candidates.length} 个闲置页面`, detail: "这些页面已通过保护检查和闲置阈值；进度可在「更多 → 任务」查看。" })) return;
  const tabIds = candidates.map((candidate) => candidate.tabId);
  const preview = await chrome.runtime.sendMessage({ type: "prepareBatch", kind: "suspend" });
  if (!preview?.ok) throw new Error(preview?.reason || "无法准备批量休眠。");
  const allowed = preview.pages.map((page) => page.tabId).filter((id) => tabIds.includes(id));
  if (!allowed.length) throw new Error("候选页面已变化，请刷新后重试。");
  const started = await chrome.runtime.sendMessage({ type: "startBatchPreview", previewId: preview.previewId, tabIds: allowed });
  if (!started?.ok) throw new Error(started?.reason || "无法开始休眠。");
  setFeedback(`已开始休眠 ${allowed.length} 个页面。`);
}

async function restoreRecentFromHome() {
  const recent = await chrome.runtime.sendMessage({ type: "getRecentSuspensions" });
  if (!Array.isArray(recent) || !recent.length) { setFeedback("没有可恢复的休眠记录。", true); return; }
  const result = await chrome.runtime.sendMessage({ type: "restoreRecentSuspension", recordId: recent[0].recordId });
  if (!result?.ok) throw new Error(result?.reason || "恢复失败。");
  setFeedback("已恢复最近的休眠页面。");
}

async function suspendCurrentFromHome() {
  const tab = dashboard?.tabs.find((item) => item.active);
  if (!tab) { setFeedback("没有找到当前页面。", true); return; }
  const result = await pageActions.perform({ ...tab }, "suspend");
  if (result?.cancelled) return;
  if (!result?.ok) throw new Error(result?.reason || "休眠失败。");
  setFeedback("当前页面已休眠。");
}

async function findFromHome(query) {
  const pages = await chrome.runtime.sendMessage({ type: "searchPages", query, limit: 6, deduplicate: true });
  if (!Array.isArray(pages) || !pages.length) { setFeedback(`没有找到「${query}」。`, true); return; }
  homeSearchResults = pages;
  const container = $("#ai-command-results");
  container.hidden = false;
  updateHTML(container, `<p class="hint">找到 ${pages.length} 项，点击打开：</p>${pages.map((page, index) => `<button type="button" class="command-result" data-command-result="${index}"><strong>${escapeHtml(page.title)}</strong><span>${escapeHtml(page.domain || page.url)}</span></button>`).join("")}`);
}

function organizeFromHome(request) {
  revealElement($("#view-organize"));
  $("#ai-scope").value = "current";
  $("#ai-request").value = request.slice(0, 240);
  $("#preview-ai-input").click();
  setFeedback("正在准备输入并生成整理建议…");
  const started = Date.now();
  const timer = setInterval(() => {
    const ready = !$("#ai-input-preview").hidden && !$("#generate-ai-brief").disabled;
    if (ready) { clearInterval(timer); $("#generate-ai-brief").click(); }
    else if (Date.now() - started > 15_000) clearInterval(timer);
  }, 250);
}

async function saveWorkspaceFromHome(name, allWindows = false) {
  const fallback = `工作区 · ${new Date().toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })}`;
  const chosen = await homeDialog({ title: allWindows ? "保存所有窗口" : "保存当前窗口", detail: "保存后可在「页面 → 工作区」按需恢复。", value: name || fallback, confirmLabel: "保存" });
  if (chosen === null) return;
  const result = await chrome.runtime.sendMessage({ type: "saveWorkspace", name: String(chosen).trim().slice(0, 80) || fallback, allWindows });
  if (!result?.ok) throw new Error(result?.reason || "保存失败。");
  setFeedback(allWindows ? "已保存所有窗口为工作区。" : "已保存当前窗口为工作区。");
}

async function runAiCommand(value) {
  const command = parseAiCommand(value);
  $("#ai-command-results").hidden = true;
  if (command.intent === "suspend-frozen") return suspendFrozenFromHome();
  if (command.intent === "suspend-idle") return suspendIdleFromHome();
  if (command.intent === "restore-recent") return restoreRecentFromHome();
  if (command.intent === "suspend-current") return suspendCurrentFromHome();
  if (command.intent === "find") return findFromHome(command.query);
  if (command.intent === "organize") return organizeFromHome(command.request);
  if (command.intent === "save-workspace") return saveWorkspaceFromHome(command.name, command.allWindows === true);
  setFeedback(`可以试试：${AI_COMMAND_EXAMPLES.slice(0, 3).join("；")}`, true);
}

$("#ai-command-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("#ai-command-input");
  const text = input.value.trim();
  if (!text) return;
  const button = event.submitter || $("#ai-command-form button");
  button.disabled = true;
  try { await runAiCommand(text); }
  catch (error) { setFeedback(error.message || "指令未完成", true); }
  finally { button.disabled = false; }
});
$("#ai-command-examples").addEventListener("click", (event) => {
  const chip = event.target.closest("[data-command-example]");
  if (!chip) return;
  $("#ai-command-input").value = chip.dataset.commandExample;
  $("#ai-command-form").requestSubmit();
});
$("#home-suggestions").addEventListener("click", (event) => {
  const chip = event.target.closest("[data-home-command]");
  if (!chip) return;
  $("#ai-command-input").value = chip.dataset.homeCommand;
  $("#ai-command-form").requestSubmit();
});
$("#ai-command-results").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-command-result]");
  if (!button) return;
  const page = homeSearchResults[Number(button.dataset.commandResult)];
  if (!page) return;
  const result = await chrome.runtime.sendMessage({ type: "openSearchResult", result: page });
  setFeedback(result?.ok ? "已打开页面。" : result?.reason || "无法打开页面", !result?.ok);
});
$("#view-more-hub").addEventListener("click", (event) => {
  const card = event.target.closest("[data-more-target]");
  if (card) revealElement($(card.dataset.moreTarget));
});

function resetAi() {
  if (aiPrepared) chrome.runtime.sendMessage({ type: "cancelAiGeneration", snapshotId: aiPrepared.snapshot.id }).catch(() => {});
  aiController?.abort();
  aiSession?.destroy?.();
  aiPort?.disconnect();
  aiBusy = false;
  $("#stop-ai").hidden = true;
  $("#preview-ai-input").disabled = false;
  $("#ai-status").textContent = "请重新预览";
  aiVersion += 1;
  aiPrepared = null;
  $("#ai-input-preview").hidden = true;
  $("#generate-ai-brief").disabled = true;
  $("#ai-brief").className = "ai-brief empty-state";
  $("#ai-brief").textContent = "分析范围已更新，请预览输入后生成建议。";
}

function renderAiSources() {
  const workspaceId = $("#ai-workspace").value;
  updateHTML($("#ai-workspace"), aiWorkspaces.map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)}${item.archived ? " · 已归档" : ""}</option>`).join("")
    || '<option value="">暂无工作区</option>');
  if (aiWorkspaces.some((item) => item.id === workspaceId)) $("#ai-workspace").value = workspaceId;
  $("#ai-workspace-field").hidden = $("#ai-scope").value !== "workspace";
  $("#ai-selection").hidden = $("#ai-scope").value !== "selected";
  if (!$("#ai-selection").hidden) {
    const fresh = !aiSelection;
    aiSelection ||= createPagedList($("#ai-tab-options"), { key: (tab) => tab.id, limit: 20, onChange: (values) => { aiChosen = values; resetAi(); },
      render: (tab) => `<span><strong>${escapeHtml(tab.title)}</strong><small>${escapeHtml(tab.domain)} · 窗口 ${tab.windowId}</small></span>` });
    aiSelection.setData(dashboard.tabs.filter((tab) => !tab.incognito && /^https?:\/\//.test(tab.url)));
    if (fresh) aiSelection.setValues(aiChosen);
  } else if (aiSelection) {
    aiChosen = aiSelection.values(); aiSelection.destroy(); aiSelection = null; $("#ai-tab-options").replaceChildren();
  }
}

const aiStateLabel = (state) => ({ open: "已打开", protected: "已保护", suspended: "休眠中", saved: "已保存" }[state] || state);

function relativeTime(timestamp) {
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1_440) return `${Math.floor(minutes / 60)} 小时前`;
  return `${Math.floor(minutes / 1_440)} 天前`;
}

function setFeedback(message = "", isError = false) {
  feedbackUI(message, isError);
}
function renderLifecycle(items = []) {
  const effects = dashboard.effects || {};
  $("#effects").textContent = `最近 30 天（最多 200 次）：成功休眠 ${effects.suspensions || 0} 次，恢复 ${effects.restores || 0} 次。${effects.sampledSuspensions ? `累计释放 JS 堆（估算）${formatMemory(effects.sampledHeapBeforeSuspendBytes)}，覆盖 ${effects.sampledSuspensions} 次休眠；这不是实际释放的物理内存。` : "暂无休眠前 JS 堆采样。"}${effects.timedRestores ? `从恢复请求到网页加载完成平均 ${effects.meanRestoreMs} ms（${effects.timedRestores} 次）。` : ""}`;
  $("#backup-reminder").hidden = !dashboard.backup?.due;
  $("#backup-reminder").textContent = "备份提醒：已到备份时间，可在设置中导出并进行恢复演练。";
  const labels = { active: "活动中", open: "已打开", idle: "已闲置", suggested: "建议休眠", suspended: "休眠中", archived: "已归档" };
  const order = ["active", "open", "idle", "suggested", "suspended", "archived"];
  const counts = Object.fromEntries(order.map((state) => [state, items.filter((item) => item.state === state)]));
  updateHTML($("#lifecycle"), order.filter((state) => counts[state].length).map((state) => `<div class="lifecycle-state">
    <span>${labels[state]}</span><strong>${counts[state].length}</strong></div>`).join("") || "暂无可展示的页面状态。");
}
function renderHealth(health) {
  const storage = health?.storage || {}, tasks = health?.tasks || health?.restore || {}, sync = health?.sync || {};
  const size = Number.isFinite(storage.bytesInUse) ? `${Math.round(storage.bytesInUse / 1024 / 1024 * 10) / 10} / ${Math.round(storage.quotaBytes / 1024 / 1024)} MB` : "不可用";
  const status = storage.level === "critical" ? "接近上限" : storage.level === "warning" ? "需要关注" : "正常";
  updateHTML($("#health"), `<div><span>本地存储</span><strong>${escapeHtml(size)}</strong><small>${status}</small></div>
    <div><span>同步版本</span><strong>v${sync.revision || 0}</strong><small>${sync.updatedAt ? relativeTime(sync.updatedAt) : "尚未同步"}</small></div>
    <div><span>待处理任务</span><strong>${tasks.pending || 0}</strong><small>${tasks.pending ? "可从任务中心继续" : "无待处理任务"}</small></div>`);
}

function pageRow(page) {
  const sourceLabels = { open: "打开页面", suspended: "休眠页面", workspace: "工作区", checkpoint: "恢复点", recent: "最近休眠", closed: "最近关闭", history: "浏览历史", bookmark: "浏览器书签" };
  const provenance = page.sources || [page];
  const sources = [...new Set(provenance.map((item) => item.workspaceName ? `工作区：${item.workspaceName}` : item.bookmarkFolders ? `书签：${item.bookmarkFolders}` : sourceLabels[item.source] || item.source))];
  const live = provenance.find((item) => item.source === "open") || provenance.find((item) => item.source === "suspended");
  const lastVisited = Math.max(0, ...provenance.map((item) => Number(item.lastVisited || 0)));
  const state = {
    open: "已打开",
    suspended: "休眠中",
    saved: "已保存",
    protected: "已保护",
    visited: "浏览历史"
  }[live?.status || page.status] || page.source;
  return `<article class="result" data-search-result data-result-index="${searchResults.indexOf(page)}" tabindex="-1">
    <div class="result-copy">
      <strong title="${escapeHtml(page.title)}">${highlightMatch(page.title, $("#page-search").value)}</strong>
      <span title="${escapeHtml(page.url)}">${highlightMatch(page.url, $("#page-search").value)}</span>
      <span>${escapeHtml(sources.join(" · "))}</span>
      ${lastVisited ? `<span title="${escapeHtml(new Date(lastVisited).toLocaleString())}">上次访问：${escapeHtml(relativeTime(lastVisited))}</span>` : ""}
    </div>
    <span class="badge">${escapeHtml(state)}</span>
    <div class="result-actions">
      <button class="action-button" data-action="open-result" data-result="${escapeHtml(JSON.stringify(page))}" type="button">${live?.source === "open" ? "切换" : live?.source === "suspended" ? "恢复" : "打开"}</button>
      ${live ? pageActionButton(dashboard?.tabs.find(tab => tab.id === live.tabId || tab.recordId && tab.recordId === live.recordId)) : ""}
      ${live ? `<button class="quiet-button" data-action="pin-result" data-result="${escapeHtml(JSON.stringify(page))}" type="button">${live.pinned ? "取消固定" : "固定"}</button>` : ""}
      <button class="quiet-button" data-action="add-result-task" data-result="${escapeHtml(JSON.stringify(page))}" type="button">加入任务</button>
    </div>
  </article>`;
}

function renderSearchPresets(presets = searchPresets) {
  searchPresets = presets;
  const selected = $("#search-preset").value;
  updateHTML($("#search-preset"), `<option value="">选择常用筛选</option>${presets.map((preset) =>
    `<option value="${escapeHtml(preset.id)}">${escapeHtml(preset.name)}</option>`).join("")}`);
  if (presets.some((preset) => preset.id === selected)) $("#search-preset").value = selected;
  $("#remove-search-preset").disabled = !$("#search-preset").value;
}

function renderSearchContextTasks(tasks) {
  contextTasks = tasks.filter((task) => task.status === "active");
  const select = $("#search-context-task"), value = select.value;
  updateHTML(select, `<option value="">不加入任务</option>${contextTasks.map((task) =>
    `<option value="${escapeHtml(task.id)}">${escapeHtml(task.name)}</option>`).join("")}`);
  if (contextTasks.some((task) => task.id === value)) select.value = value;
}

function searchFilterValues() {
  return {
    source: $("#search-source").value, status: $("#search-status").value, windowId: $("#search-window").value,
    workspaceId: $("#search-workspace").value, periodDays: Number($("#search-period").value),
    sort: $("#search-sort").value, domain: $("#search-domain").value.trim()
  };
}

function focusSearchResult(index) {
  const rows = [...document.querySelectorAll("[data-search-result]")];
  if (!rows.length) return;
  selectedResultIndex = Math.max(0, Math.min(rows.length - 1, index));
  rows.forEach((row, rowIndex) => {
    const selected = rowIndex === selectedResultIndex;
    row.classList.toggle("is-selected", selected);
    row.tabIndex = selected ? 0 : -1;
  });
  rows[selectedResultIndex].focus({ preventScroll: true });
}

function candidateRow(candidate) {
  const tab = dashboard.tabs.find((item) => item.id === candidate.tabId);
  if (!tab) return "";
  return `<article class="result">
    <div class="result-copy">
      <strong title="${escapeHtml(tab.title)}">${escapeHtml(tab.title)}</strong>
      <span>${escapeHtml([candidate.explanation, candidate.estimatedJSHeap ? `预计释放 ${formatMemory(candidate.estimatedJSHeap)}` : ""].filter(Boolean).join(" · "))}</span>
    </div>
    <div class="candidate-actions">
      <button class="action-button" data-action="suspend" data-tab-id="${tab.id}" type="button">休眠</button>
      <details class="candidate-more"><summary>更多操作</summary><div class="saved-actions">
        <button class="quiet-button" data-action="focus-candidate" data-tab-id="${tab.id}" type="button">查看页面</button>
        <button class="quiet-button" data-action="protect-hour" data-tab-id="${tab.id}" type="button">保护 1 小时</button>
        <button class="quiet-button" data-action="protect-session" data-tab-id="${tab.id}" type="button">会话保护</button>
      </div></details>
    </div>
  </article>`;
}

function formatMemory(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "未知";
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

function rendererRow(renderer) {
  const pages = renderer.tabs.map((tab) => tab.title).join("、");
  const isHeap = renderer.kind === "heap";
  const label = isHeap ? "网页 JS 堆（估算）" : `Renderer ${renderer.processId}`;
  const detail = isHeap
    ? renderer.measurementNote
      ? `${renderer.measurementNote}${renderer.sampledAt ? ` · ${relativeTime(renderer.sampledAt)}` : ""}`
      : `已分配 ${formatMemory(renderer.jsMemoryAllocated)}`
    : `${renderer.tabCount > 1 ? `${renderer.tabCount} 个网页共享` : "1 个网页"} · JS ${formatMemory(renderer.jsMemoryUsed)}`;
  const value = isHeap ? formatMemory(renderer.jsMemoryUsed) : formatMemory(renderer.privateMemory);
  return `<article class="result">
    <div class="result-copy">
      <strong title="${escapeHtml(pages)}">${escapeHtml(pages)}</strong>
      <span>${label} · ${escapeHtml(detail)}</span>
    </div>
    <span class="resource-value">${value}</span>
    ${isHeap ? pageActionButton(dashboard?.tabs.find(tab => tab.id === renderer.tabs[0]?.id)) : ""}
  </article>`;
}

function reviewRow(review) {
  const memory = review.reclaimableMeasuredTabs ? `预计 ${formatMemory(review.reclaimableJSHeap)}` : "暂无内存估算";
  const organization = [`${review.candidateCount || 0} 项建议`, review.duplicateCount ? `${review.duplicateCount} 个重复页` : "", review.archivedWorkspaceCount ? `归档 ${review.archivedWorkspaceCount} 个工作区` : ""].filter(Boolean).join(" · ");
  const status = review.status || "completed";
  const labels = { completed: "已完成", running: "运行中", failed: "失败", interrupted: "后台中断" };
  return `<article class="timeline-item review-entry">
    <span class="timeline-kind">${review.trigger === "scheduled" ? "定时" : review.trigger === "retry" ? "重试" : "手动"}</span>
    <div><strong>${relativeTime(review.createdAt)}巡检 · ${labels[status] || status}</strong>
    <span>${review.checkpointTabCount || 0} 页恢复点 · ${organization} · ${memory}${review.durationMs != null ? ` · ${(review.durationMs / 1000).toFixed(1)} 秒` : ""}${review.caughtUp ? " · 离线后补跑" : ""}</span>
    ${review.stage && status !== "completed" ? `<span>阶段：${escapeHtml(review.stage)}</span>` : ""}
    ${review.error ? `<span class="review-error">${escapeHtml(review.error)}</span>` : ""}</div>
    ${["failed", "interrupted"].includes(status) ? `<button class="quiet-button" data-action="retry-review" data-id="${escapeHtml(review.id)}" type="button">重试</button>` : ""}
  </article>`;
}

function renderDiagnostics(result) {
  const container = $("#renderer-diagnostics");
  if (!result?.ok) {
    diagnosticList?.destroy(); diagnosticList = null;
    container.className = "results empty-state";
    container.textContent = result?.reason || "浏览器未提供 Renderer 内存数据。";
    return;
  }
  container.className = result.renderers.length ? "results" : "results empty-state";
  diagnosticMode = result.mode || "heap";
  diagnosticList ||= createPagedList(container, { key: (item) => item.listId, selectable: false, render: rendererRow });
  diagnosticList.setData(result.renderers.map((renderer, index) => ({ ...renderer, listId: renderer.listId ?? renderer.processId ?? index, title: renderer.tabs.map((tab) => tab.title).join(" ") })));
}

function renderHome(data, recent) {
  const windowId = data.tabs.find((tab) => tab.active)?.windowId;
  const tabs = data.tabs.filter((tab) => tab.windowId === windowId && /^https?:/.test(tab.url));
  $("#home-tab-count").textContent = tabs.length ? `${tabs.length} 页` : "";
  const shown = tabs.slice(0, 6);
  const rows = shown.map((tab) => {
    const status = tab.suspended ? "已休眠" : tab.frozen ? "浏览器已冻结" : tab.status === "protected" ? "已保护" : "已打开";
    return `<article class="home-tab-row"><div class="home-tab-copy"><strong>${escapeHtml(tab.title)}</strong><span>${escapeHtml(tab.domain || "")} · ${status}</span></div>${pageActionButton(tab)}</article>`;
  });
  const frozenCount = tabs.filter((tab) => tab.frozen && !tab.suspended).length;
  if (frozenCount) rows.push(`<button type="button" class="quiet-button" data-home-frozen>接管 ${frozenCount} 个已冻结页面</button>`);
  if (tabs.length > shown.length) rows.push(`<button type="button" class="quiet-button" data-home-all="pages">查看全部 ${tabs.length} 页</button>`);
  updateHTML($("#home-tabs"), rows.join("") || "当前窗口没有可显示的网页。");

  const suggestions = [];
  const tabIds = new Set(tabs.map((tab) => tab.id));
  const windowCandidates = data.candidates.filter((candidate) => tabIds.has(candidate.tabId));
  if (windowCandidates.length) suggestions.push({ command: "休眠所有闲置页面", label: `休眠 ${windowCandidates.length} 个闲置页面` });
  if (recent.length) suggestions.push({ command: "恢复刚才那个页面", label: `恢复最近休眠的「${recent[0].title || recent[0].originalUrl}」` });
  if ((data.organization?.duplicates || []).length) suggestions.push({ command: "按主题整理这些页面", label: `有 ${data.organization.duplicates.length} 组重复页面，按主题整理` });
  if (tabs.length >= 3) suggestions.push({ command: "保存当前窗口为工作区", label: "保存当前窗口为工作区" });
  updateHTML($("#home-suggestions"), suggestions.slice(0, 2).map((item) => `<button type="button" class="suggestion-chip" data-home-command="${escapeHtml(item.command)}">${escapeHtml(item.label)}</button>`).join("") || "暂无建议，直接在上方输入指令。");
}

$("#home-tabs").addEventListener("click", (event) => {
  if (event.target.closest("[data-home-all]")) revealElement($("#view-pages"));
  if (event.target.closest("[data-home-frozen]")) suspendFrozenFromHome().catch((error) => setFeedback(error.message, true));
});

async function refreshDashboard() {
  const [data, workspaces, trash, recent, checkpoints, reviews, operations, closed, health, contextTaskResult, searchPresetResult] = await Promise.all([
    chrome.runtime.sendMessage({ type: "getDashboard", browserStats: !document.querySelector("#view-resources").hidden }), chrome.runtime.sendMessage({ type: "getWorkspaces" }),
    chrome.runtime.sendMessage({ type: "getWorkspaceTrash" }), chrome.runtime.sendMessage({ type: "getRecentSuspensions" }),
    chrome.runtime.sendMessage({ type: "getRecoveryCheckpoints" }), chrome.runtime.sendMessage({ type: "getResourceReviews" }),
    chrome.runtime.sendMessage({ type: "getOperations" }), chrome.runtime.sendMessage({ type: "getClosedPages" }), chrome.runtime.sendMessage({ type: "getHealth" }),
    chrome.runtime.sendMessage({ type: "listContextTasks" }), chrome.runtime.sendMessage({ type: "getSearchPresets" })
  ]);
  dashboard = data;
  nativeUI.render(data.browserResources);
  budgetUI.update(data.budget);
  aiWorkspaces = workspaces;
  workspaceUI.setData(aiWorkspaces, trash, await chrome.runtime.sendMessage({ type: "getWorkspaceBindings" }));
  sessionUI.setData(checkpoints, closed, data.settings);
  await Promise.all([taskUI.update(), restoreUI.update(), contextUI.update()]);
  renderSearchContextTasks(contextTaskResult.tasks || []);
  renderSearchPresets(searchPresetResult.presets || []);
  if (!historyPolicyDirty) $("#history-excluded-domains").value = (data.settings.historyExcludedDomains || []).join("\n");
  for (const [selector, html] of [
    ["#search-window", [...new Set(data.tabs.map((tab) => tab.windowId))].map((id) => `<option value="${id}">窗口 ${id}</option>`).join("")],
    ["#search-workspace", workspaces.map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)}</option>`).join("")]
  ]) {
    const select = $(selector), value = select.value;
    updateHTML(select, `<option value="">全部${selector.endsWith("window") ? "窗口" : "工作区"}</option>` + html);
    if ([...select.options].some((item) => item.value === value)) select.value = value;
  }
  renderAiSources();
  const { summary, settings } = dashboard;
  $("#state").textContent = settings.resourceControlMode === "browser"
    ? "自动休眠由浏览器负责 · TabWise 手动接管"
    : settings.autoSuspend
      ? `自动休眠开启 · ${settings.idleMinutes} 分钟阈值`
      : `${summary.unloaded} 个页面处于休眠`;
  $("#overview-eligible").textContent = summary.eligible;
  $("#overview-suspended").textContent = summary.unloaded;
  $("#overview-heap").textContent = formatMemory(summary.jsHeapUsage);
  if (diagnosticMode !== "renderer") renderDiagnostics({ ok: true, mode: "heap", renderers: buildCachedPageDiagnostics(dashboard.tabs) });
  renderHealth(health);
  renderLifecycle(data.lifecycle);
  $("#sampling-coverage").textContent = `已采样 ${summary.jsHeapMeasuredTabs} / ${summary.jsHeapEligibleTabs} 个网页。每分钟轮转最多 25 页，同时测量不超过 4 页；立即更新可采样全部。JS 堆为估算值。`;
  if (!aiPrepared && !aiBusy) $("#ai-status").textContent = settings.aiProvider === "ollama" ? "Ollama" : settings.aiProvider === "compatible" ? "兼容 API" : "浏览器内置";
  $("#measure-resources").textContent = "立即更新";
  $("#candidate-count").textContent = dashboard.candidates.length ? `${dashboard.candidates.length} 项` : "无";
  $("#reclaim-summary").textContent = dashboard.summary.reclaimableMeasuredTabs
    ? `${dashboard.candidates.length} 个候选中，有 ${dashboard.summary.reclaimableMeasuredTabs} 个已采样；预计可释放 ${formatMemory(dashboard.summary.reclaimableJSHeap)} JS 堆。`
    : "仅显示已经通过当前保护策略和闲置阈值检查的页面。";
  $("#candidates").className = dashboard.candidates.length ? "results" : "results empty-state";
  const frozenUnknown = dashboard.tabs.filter((tab) => tab.frozen && !tab.suspended && tab.reason === "Protection status unknown").length;
  updateHTML($("#candidates"), dashboard.candidates.map(candidateRow).join("")
    || (frozenUnknown ? `目前没有可自动休眠的页面。${frozenUnknown} 个页面已被浏览器冻结，TabWise 无法在冻结状态下检查未保存内容；激活一次完成保护检查后即可自动接管。` : "目前没有可自动休眠的页面。"));
  const labels = { ready: "可撤销", pending: "操作未完成", undoing: "撤销未完成", undone: "已撤销", partial: "部分已撤销", conflict: "状态冲突" };
  $("#operations").className = operations.length ? "timeline" : "timeline empty-state";
  updateHTML($("#operations"), operations.map((entry) => `<article class="operation-item">
    <div><strong>${escapeHtml(entry.label)}</strong><small>${relativeTime(entry.createdAt)} · ${labels[entry.status] || entry.status}</small>
    ${(entry.results || []).map((result) => `<p class="${result.ok ? "" : "is-error"}">${escapeHtml(result.reason)}</p>`).join("")}</div>
    ${entry.status === "ready" ? `<button class="quiet-button" data-undo="${entry.id}" type="button">撤销</button>` : ""}</article>`).join("") || "操作后可在这里撤销。");
  $("#review-schedule").textContent = settings.scheduledReviewEnabled
    ? `每天 ${String(settings.scheduledReviewHour).padStart(2, "0")}:${String(settings.scheduledReviewMinute || 0).padStart(2, "0")} 保存恢复点并巡检资源${settings.scheduledArchiveEnabled ? `；${settings.scheduledArchiveDays} 天未打开的工作区将归档` : ""}；错过运行后补跑一次。`
    : "定时巡检已关闭；可随时手动运行，巡检不会自动休眠页面。";
  $("#resource-reviews").className = reviews.length ? "timeline" : "timeline empty-state";
  updateHTML($("#resource-reviews"), reviews.map(reviewRow).join("") || "暂无资源巡检记录。");
  const timeline = [
    ...recent.slice(0, 3).map((record) => ({
      kind: "休眠",
      title: record.title || record.originalUrl,
      description: `${new URL(record.originalUrl).hostname} · ${relativeTime(record.suspendedAt)}`,
      at: record.suspendedAt,
      action: "restore-recent",
      id: record.recordId
    })),
    ...checkpoints.slice(0, 3).map((checkpoint) => ({
      kind: "恢复点",
      title: `${checkpoint.tabs.length} 个页面`,
      description: relativeTime(checkpoint.createdAt),
      at: checkpoint.createdAt,
      action: "restore-checkpoint",
      id: checkpoint.id
    }))
  ].sort((left, right) => right.at - left.at);
  $("#timeline").className = timeline.length ? "timeline" : "timeline empty-state";
  updateHTML($("#timeline"), timeline.map((entry) => `<article class="timeline-item">
    <span class="timeline-kind">${escapeHtml(entry.kind)}</span>
    <div><strong>${escapeHtml(entry.title)}</strong><span>${escapeHtml(entry.description)}</span></div>
    <button class="quiet-button" data-action="${entry.action}" data-id="${escapeHtml(entry.id)}" type="button">打开</button>
  </article>`).join("") || "恢复点和最近休眠记录会显示在这里。");
  renderHome(data, recent);
  await search();
}

async function search() {
  const version = ++searchVersion;
  const startedAt = performance.now();
  const query = $("#page-search").value.trim();
  $("#search-results").setAttribute("aria-busy", "true");
  const catalog = await chrome.runtime.sendMessage({ type: "searchPageCatalog", query, limit: SEARCH_PAGE_SIZE, offset: searchPage * SEARCH_PAGE_SIZE,
    ...searchFilterValues() });
  if (version !== searchVersion) return;
  $("#search-results").setAttribute("aria-busy", "false");
  if (!catalog.ok) throw new Error(catalog.reason || "搜索暂时不可用");
  const { results, total, historyStatus, bookmarkStatus } = catalog;
  searchResults = results;
  selectedResultIndex = -1;
  const pages = Math.max(1, Math.ceil(total / SEARCH_PAGE_SIZE));
  if (searchPage >= pages) { searchPage = pages - 1; return search(); }
  historyEnabled = !["off", "permission-required"].includes(historyStatus.state);
  $("#toggle-history-search").textContent = historyEnabled ? "关闭" : "开启";
  $("#toggle-history-search").disabled = historyBusy;
  $("#history-search-status").textContent = historyStatus.state === "on"
    ? `已纳入 ${historyStatus.count.toLocaleString()} 个网址 · 最近 14 天${historyStatus.excludedCount ? ` · 已排除 ${historyStatus.excludedCount} 个网址` : ""}${historyStatus.truncated ? "，已达到 10,000 条上限" : ""}。`
    : historyStatus.state === "error" ? `暂时无法读取历史：${historyStatus.error}。其他页面仍可搜索。`
      : historyStatus.state === "permission-required" ? "历史权限已撤销。点击开启可重新授权。" : "开启后可搜索浏览器已有的历史记录，仅在本地使用。";
  bookmarkEnabled = !["off", "permission-required"].includes(bookmarkStatus.state);
  $("#toggle-bookmark-search").textContent = bookmarkEnabled ? "关闭" : "开启";
  $("#toggle-bookmark-search").disabled = bookmarkBusy;
  $("#bookmark-search-status").textContent = bookmarkStatus.state === "on"
    ? `已纳入 ${bookmarkStatus.count.toLocaleString()} 个书签${bookmarkStatus.truncated ? "，已达到 10,000 条上限" : ""}。`
    : bookmarkStatus.state === "error" ? `暂时无法读取书签：${bookmarkStatus.error}。其他页面仍可搜索。`
      : bookmarkStatus.state === "permission-required" ? "书签权限已撤销。点击开启可重新授权。" : "开启后可搜索书签栏和书签文件夹中的网页，仅在本地使用。";
  const elapsed = Number(catalog.elapsedMs || performance.now() - startedAt);
  $("#search-count").textContent = `${query ? "找到" : "可查找"} ${total.toLocaleString()} 个页面${total ? ` · ${searchPage * SEARCH_PAGE_SIZE + 1}–${Math.min(total, (searchPage + 1) * SEARCH_PAGE_SIZE)}` : ""} · ${elapsed} ms`;
  $("#search-pagination").hidden = pages <= 1;
  $("#search-page-number").textContent = `${searchPage + 1} / ${pages}`;
  $("#search-previous").disabled = searchPage === 0;
  $("#search-next").disabled = searchPage >= pages - 1;
  $("#search-results").className = results.length ? "results" : "results empty-state";
  updateHTML($("#search-results"), results.map(pageRow).join("") || ($("#search-source").value === "history" && !historyEnabled ? "开启近两周浏览历史后，可在这里查找之前访问的页面。" : "未找到匹配的本地页面记录。"));
}

$("#page-search").addEventListener("input", () => {
  searchPage = 0;
  searchVersion++;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => search().catch((error) => setFeedback(error.message, true)), 120);
});
document.querySelectorAll(".search-filters select").forEach((select) => select.addEventListener("change", () => {
  searchPage = 0; searchVersion++; search().catch((error) => setFeedback(error.message, true));
}));
$("#search-domain").addEventListener("input", () => {
  searchPage = 0; clearTimeout(searchTimer);
  searchTimer = setTimeout(() => search().catch((error) => setFeedback(error.message, true)), 120);
});
$("#search-previous").addEventListener("click", () => { searchPage = Math.max(0, searchPage - 1); search().catch((error) => setFeedback(error.message, true)); });
$("#search-next").addEventListener("click", () => { searchPage++; search().catch((error) => setFeedback(error.message, true)); });
$("#search-preset").addEventListener("change", () => {
  const preset = searchPresets.find((item) => item.id === $("#search-preset").value);
  $("#remove-search-preset").disabled = !preset;
  if (!preset) return;
  $("#search-source").value = preset.source; $("#search-status").value = preset.status;
  $("#search-period").value = String(preset.periodDays); $("#search-sort").value = preset.sort;
  $("#search-domain").value = preset.domain; $("#search-workspace").value = preset.workspaceId;
  $("#search-window").value = preset.windowId; searchPage = 0;
  search().catch((error) => setFeedback(error.message, true));
});
$("#save-search-preset").addEventListener("click", async () => {
  const name = window.prompt("筛选名称");
  if (!name?.trim()) return;
  try {
    const result = await chrome.runtime.sendMessage({ type: "saveSearchPreset", preset: { name, ...searchFilterValues() } });
    if (!result.ok) throw new Error(result.reason);
    renderSearchPresets(result.presets); setFeedback("已保存常用筛选。");
  } catch (error) { setFeedback(error.message, true); }
});
$("#remove-search-preset").addEventListener("click", async () => {
  const id = $("#search-preset").value;
  if (!id) return;
  try {
    const result = await chrome.runtime.sendMessage({ type: "removeSearchPreset", id });
    if (!result.ok) throw new Error(result.reason);
    renderSearchPresets(result.presets); setFeedback("已删除常用筛选。");
  } catch (error) { setFeedback(error.message, true); }
});
$("#toggle-history-search").addEventListener("click", async () => {
  const enable = !historyEnabled;
  historyBusy = true;
  $("#toggle-history-search").disabled = true;
  try {
    // Request directly in the click handler to retain the browser user gesture.
    if (enable && !await chrome.permissions.request({ permissions: ["history"] })) {
      setFeedback("未获得历史记录权限，仍可搜索打开和保存的页面。");
      return;
    }
    const result = await chrome.runtime.sendMessage({ type: "setHistorySearch", enabled: enable });
    if (!result.ok) throw new Error(result.reason);
    if (!enable) await chrome.permissions.remove({ permissions: ["history"] });
    searchPage = 0;
    await search();
  } catch (error) { setFeedback(error.message, true); }
  finally { historyBusy = false; $("#toggle-history-search").disabled = false; }
});
$("#save-history-policy").addEventListener("click", async () => {
  const domains = $("#history-excluded-domains").value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  try {
    const settings = await chrome.runtime.sendMessage({ type: "updateSettings", settings: { historyExcludedDomains: domains } });
    $("#history-excluded-domains").value = (settings.historyExcludedDomains || []).join("\n");
    historyPolicyDirty = false;
    searchPage = 0; await search(); setFeedback("历史排除域名已保存。");
  } catch (error) { setFeedback(error.message, true); }
});
$("#history-excluded-domains").addEventListener("input", () => { historyPolicyDirty = true; });
$("#clear-history-cache").addEventListener("click", async () => {
  try {
    const result = await chrome.runtime.sendMessage({ type: "clearHistorySearchCache" });
    if (!result.ok) throw new Error(result.reason);
    await search(); setFeedback("历史搜索内存缓存已清空。");
  } catch (error) { setFeedback(error.message, true); }
});
$("#toggle-bookmark-search").addEventListener("click", async () => {
  const enable = !bookmarkEnabled;
  bookmarkBusy = true;
  $("#toggle-bookmark-search").disabled = true;
  try {
    if (enable && !await chrome.permissions.request({ permissions: ["bookmarks"] })) {
      setFeedback("未获得书签权限，仍可搜索当前标签和保存页面。");
      return;
    }
    const result = await chrome.runtime.sendMessage({ type: "setBookmarkSearch", enabled: enable });
    if (!result.ok) throw new Error(result.reason);
    if (!enable) await chrome.permissions.remove({ permissions: ["bookmarks"] });
    searchPage = 0;
    await search();
  } catch (error) { setFeedback(error.message, true); }
  finally { bookmarkBusy = false; $("#toggle-bookmark-search").disabled = false; }
});
chrome.permissions.onRemoved.addListener((permissions) => {
  if (!permissions.permissions?.some((permission) => ["history", "bookmarks"].includes(permission))) return;
  searchVersion++;
  $("#search-results").replaceChildren();
  searchPage = 0;
  search().catch((error) => setFeedback(error.message, true));
});

document.body.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  button.disabled = true;
  try {
    let result, feedbackMessage;
    if (button.dataset.action === "open-result") result = await chrome.runtime.sendMessage({ type: "openSearchResult", result: JSON.parse(button.dataset.result) });
    if (button.dataset.action === "pin-result") result = await chrome.runtime.sendMessage({ type: "pinSearchResult", result: JSON.parse(button.dataset.result) });
    if (button.dataset.action === "add-result-task") {
      const task = contextTasks.find((item) => item.id === $("#search-context-task").value);
      if (!task) throw new Error("请先在筛选范围中选择要加入的任务。");
      result = await chrome.runtime.sendMessage({ type: "attachSearchContextSource", taskId: task.id, revision: task.revision,
        result: JSON.parse(button.dataset.result), confirm: true });
      if (result.ok) feedbackMessage = result.duplicate ? "该页面已在任务资料中。" : `已加入任务“${task.name}”。`;
    }
    if (button.dataset.action === "focus-candidate") result = await chrome.runtime.sendMessage({ type: "focusTab", tabId: Number(button.dataset.tabId) });
    if (button.dataset.action === "suspend") result = await chrome.runtime.sendMessage({ type: "directSuspendTab", tabId: Number(button.dataset.tabId) });
    if (["protect-hour", "protect-session"].includes(button.dataset.action)) result = await chrome.runtime.sendMessage({ type: "protectTab", tabId: Number(button.dataset.tabId), duration: button.dataset.action === "protect-hour" ? "hour" : "session" });
    if (button.dataset.action === "restore-recent") result = await chrome.runtime.sendMessage({ type: "restoreRecentSuspension", recordId: button.dataset.id });
    if (button.dataset.action === "restore-checkpoint") {
      await restoreUI.open("checkpoint", button.dataset.id);
      return;
    }
    if (button.dataset.action === "retry-review") result = await chrome.runtime.sendMessage({ type: "retryResourceReview", reviewId: button.dataset.id });
    setFeedback(feedbackMessage || (result?.ok ? "操作已完成" : suspensionReasonText(result?.reason) || "操作未完成"), !result?.ok);
    await loadDashboard();
  } catch (error) {
    setFeedback(error.message || "操作未完成", true);
  } finally {
    button.disabled = false;
  }
});

$("#save-workspace").addEventListener("click", () => {
  revealElement($("#save-workspace"));
  $("#save-workspace-form").hidden = !$("#save-workspace-form").hidden;
  if (!$("#save-workspace-form").hidden) $("#save-workspace-form input").focus();
});
$("#cancel-workspace").addEventListener("click", () => {
  $("#save-workspace-form").hidden = true;
  $("#save-workspace").focus();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey
    && !event.target.closest("input, textarea, select, [contenteditable], dialog")) {
    event.preventDefault(); revealElement($("#page-search"), { focus: true });
  }
  if (event.target === $("#page-search") || event.target.closest("[data-search-result]")) {
    if (event.key === "ArrowDown") { event.preventDefault(); focusSearchResult(selectedResultIndex + 1); }
    if (event.key === "ArrowUp") { event.preventDefault(); focusSearchResult(selectedResultIndex - 1); }
    if (event.key === "Enter" && selectedResultIndex >= 0 && searchResults[selectedResultIndex]) {
      event.preventDefault();
      chrome.runtime.sendMessage({ type: "openSearchResult", result: { ...searchResults[selectedResultIndex], background: event.metaKey || event.ctrlKey } })
        .then((result) => setFeedback(result?.ok ? (event.metaKey || event.ctrlKey ? "已在后台打开。" : "操作已完成") : suspensionReasonText(result?.reason) || "操作未完成", !result?.ok))
        .catch((error) => setFeedback(error.message, true));
    }
  }
});
$("#save-workspace-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  const button = form.querySelector("button");
  button.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: "saveWorkspace", name: form.elements.name.value, allWindows: form.elements.allWindows.checked });
    if (!result?.id) throw new Error(result?.reason || "无法保存工作区。");
    form.reset(); form.hidden = true;
    setFeedback("已保存当前窗口");
    await loadDashboard();
  } catch (error) { setFeedback(error.message, true); }
  finally { button.disabled = false; }
});

$("#save-checkpoint").addEventListener("click", async () => {
  const result = await chrome.runtime.sendMessage({ type: "createRecoveryCheckpoint" });
  setFeedback(result?.ok ? `已保存 ${result.count} 个页面` : result?.reason, !result?.ok);
  await loadDashboard();
});
$("#measure-resources").addEventListener("click", async () => {
  const button = $("#measure-resources");
  button.disabled = true;
  try {
    let result = await chrome.runtime.sendMessage({ type: "getResourceDiagnostics" });
    renderDiagnostics(result);
    setFeedback(result.ok ? "已采集一次网页内存快照" : result.reason, !result.ok);
    if (result.ok) await loadDashboard();
  } catch {
    const result = { ok: false, reason: "当前浏览器无法读取网页内存。" };
    renderDiagnostics(result);
    setFeedback(result.reason, true);
  } finally {
    button.disabled = false;
  }
});

$("#run-resource-review").addEventListener("click", async () => {
  const button = $("#run-resource-review");
  button.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: "runResourceReview" });
    setFeedback(result?.ok ? `已完成巡检并保存 ${result.review.checkpointTabCount} 页恢复点` : result?.reason || "资源巡检未完成", !result?.ok);
    await loadDashboard();
  } finally {
    button.disabled = false;
  }
});

async function createLocalModel() {
  const Model = globalThis.LanguageModel;
  if (!Model?.availability || !Model?.create) throw new Error("当前 Chrome 未提供本地 AI 模型。");
  const availability = await Model.availability();
  if (!["available", "readily"].includes(availability)) {
    throw new Error(availability === "downloadable" || availability === "downloading"
      ? "浏览器正在准备本地模型，请稍后重试。"
      : "当前浏览器或管理员策略未启用本地 AI 模型。");
  }
  return Model.create({ temperature: 0.2, topK: 3 });
}

$("#ai-scope").addEventListener("change", () => { resetAi(); renderAiSources(); });
$("#ai-workspace").addEventListener("change", resetAi);
$("#ai-request").addEventListener("input", resetAi);
$("#refresh-ai-sources").addEventListener("click", () => {
  resetAi();
  loadDashboard().catch((error) => setFeedback(error.message, true));
});

$("#preview-ai-input").addEventListener("click", async () => {
  if (aiBusy) return;
  resetAi();
  const version = aiVersion;
  const button = $("#preview-ai-input");
  button.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({
      type: "prepareAiAnalysis", scope: $("#ai-scope").value, workspaceId: $("#ai-workspace").value,
      tabIds: aiSelection?.values() || [],
      request: $("#ai-request").value
    });
    if (version !== aiVersion) return;
    if (!result?.ok) throw new Error(result?.reason || "无法准备分析输入。");
    aiPrepared = result;
    const { snapshot } = result;
    $("#ai-input-summary").textContent = `${snapshot.pages.length} 页 · 接收方：${snapshot.recipient} · 整理目标：${snapshot.request || "无"}`;
    $("#ai-input-pages").innerHTML = snapshot.pages.map((page) => `<div class="ai-page"><span>
      <strong>${page.pageId}. ${escapeHtml(page.title)}</strong><small>${escapeHtml(page.domain)} · ${escapeHtml(aiStateLabel(page.status))}</small></span></div>`).join("");
    $("#ai-input-preview").hidden = false;
    $("#generate-ai-brief").disabled = false;
    $("#ai-brief").textContent = "请核对以上输入，然后生成主题建议。";
  } catch (error) {
    if (version === aiVersion) $("#ai-brief").textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

function renderAiPlan(plan, snapshot) {
  const output = $("#ai-brief");
  output.className = "ai-brief ai-themes";
  output.innerHTML = plan.groups.map((group, index) => `<article class="ai-theme" data-group-index="${index}">
    <label class="ai-request-field"><span>主题名称</span><input class="ai-theme-name" maxlength="80" value="${escapeHtml(group.name)}"></label>
    <p class="ai-reason">归类依据：${escapeHtml(group.reason)}</p>
    <fieldset class="ai-members"><legend>主题成员（可取消勾选）</legend>${group.pageIds.map((id) => {
      const page = snapshot.pages.find((item) => item.pageId === id);
      return `<label class="ai-page"><input type="checkbox" value="${id}" checked><span><strong>${id}. ${escapeHtml(page.title)}</strong><small>${escapeHtml(page.domain)} · ${escapeHtml(aiStateLabel(page.status))}</small></span></label>`;
    }).join("")}</fieldset>
    <div class="ai-actions">
      <button class="action-button" data-ai-action="group" type="button" ${snapshot.scope === "workspace" || group.pageIds.length < 2 ? "disabled" : ""}>建立标签组</button>
      <button class="action-button" data-ai-action="save" type="button">保存为工作区</button>
    </div>
    <div class="ai-confirmation" hidden><p></p><div class="ai-actions"><button class="action-button" data-ai-action="confirm" type="button">确认应用</button><button class="quiet-button" data-ai-action="cancel" type="button">取消</button></div></div>
    <p class="ai-group-feedback" role="status"></p>
  </article>`).join("") || "未找到有可靠依据的主题。可以调整范围或整理目标后重新生成。";
}

$("#generate-ai-brief").addEventListener("click", async () => {
  if (!aiPrepared || aiBusy) return;
  const prepared = aiPrepared;
  const version = aiVersion;
  const button = $("#generate-ai-brief");
  const output = $("#ai-brief");
  button.disabled = true;
  aiBusy = true;
  const controller = new AbortController();
  aiController = controller;
  const port = chrome.runtime.connect({ name: "tabwise-ai" });
  port.postMessage({ snapshotId: prepared.snapshot.id });
  aiPort = port;
  $("#stop-ai").hidden = false;
  $("#preview-ai-input").disabled = true;
  $("#ai-status").textContent = "生成中";
  output.className = "ai-brief";
  output.textContent = "正在通过所选模型整理网页元数据…";
  let session;
  try {
    let result;
    if (prepared.provider !== "browser") {
      result = await chrome.runtime.sendMessage({ type: "generateAiThemes", snapshotId: prepared.snapshot.id });
    } else {
      result = await chrome.runtime.sendMessage({ type: "beginAiGeneration", snapshotId: prepared.snapshot.id });
      if (version !== aiVersion) return;
      if (!result?.ok) throw new Error(result?.reason);
      if (!result.cached) {
        session = await createLocalModel();
        if (version !== aiVersion) return;
        aiSession = session;
        const answer = await session.prompt(prepared.prompt, { responseConstraint: prepared.schema, signal: controller.signal });
        if (version !== aiVersion) return;
        result = await chrome.runtime.sendMessage({ type: "acceptAiPlan", snapshotId: prepared.snapshot.id, answer });
      }
    }
    if (version !== aiVersion) return;
    if (!result?.ok) throw new Error(result?.reason || "未能生成主题建议。");
    renderAiPlan(result.plan, prepared.snapshot);
    $("#ai-status").textContent = result.cached ? "缓存 · 已重新校验" : "结构已校验";
  } catch (error) {
    if (version !== aiVersion) return;
    output.className = "ai-brief empty-state";
    output.textContent = `${error.message || "无法生成 AI 建议。"} 可重新预览后重试；本地搜索和 Popup 的按域名整理仍可使用。`;
    $("#ai-status").textContent = "不可用";
  } finally {
    session?.destroy?.();
    port.disconnect();
    if (aiPort === port) aiPort = null;
    if (aiController === controller) { aiController = null; aiSession = null; }
    if (version === aiVersion) {
      aiBusy = false;
      $("#stop-ai").hidden = true;
      $("#preview-ai-input").disabled = false;
      button.disabled = true;
    }
  }
});

$("#stop-ai").addEventListener("click", () => {
  resetAi();
  $("#ai-brief").textContent = "生成已停止，请重新预览后再试。";
});
$("#clear-ai-cache").addEventListener("click", async () => {
  resetAi();
  const result = await chrome.runtime.sendMessage({ type: "clearAiCache" });
  $("#ai-brief").textContent = result?.ok ? "建议缓存已清空，下次生成将重新调用模型。" : result?.reason;
});
window.addEventListener("pagehide", () => {
  aiController?.abort();
  aiSession?.destroy?.();
  if (aiPrepared) chrome.runtime.sendMessage({ type: "cancelAiGeneration", snapshotId: aiPrepared.snapshot.id }).catch(() => {});
});
$("#operations").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-undo]");
  if (!button) return;
  button.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: "undoOperation", operationId: button.dataset.undo });
    setFeedback(result?.ok ? `已撤销 ${result.restored} 项；详情见操作记录。` : result?.reason, !result?.ok);
    await loadDashboard();
  } catch (error) { setFeedback(error.message, true); button.disabled = false; }
});
$("#ai-brief").addEventListener("input", (event) => {
  const theme = event.target.closest(".ai-theme");
  if (theme) theme.querySelector(".ai-confirmation").hidden = true;
});
$("#ai-brief").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-ai-action]");
  const theme = button?.closest(".ai-theme");
  if (!theme || !aiPrepared) return;
  const confirmation = theme.querySelector(".ai-confirmation");
  const feedback = theme.querySelector(".ai-group-feedback");
  const action = button.dataset.aiAction;
  if (action === "cancel") { confirmation.hidden = true; return; }
  const pageIds = [...theme.querySelectorAll(".ai-members input:checked")].map((input) => Number(input.value));
  const name = theme.querySelector(".ai-theme-name").value.trim();
  if (!name || !pageIds.length) { feedback.textContent = "请填写主题名并保留至少一个成员。"; feedback.classList.add("is-error"); return; }
  if (action !== "confirm") {
    confirmation.dataset.action = action;
    confirmation.querySelector("p").textContent = action === "save"
      ? `保存“${name}”为工作区，共 ${pageIds.length} 页；当前标签保持打开。`
      : `将 ${pageIds.length} 页加入标签组“${name}”；活动、固定和音频页面无法应用。`;
    confirmation.hidden = false;
    return;
  }
  const version = aiVersion;
  const applyAction = confirmation.dataset.action;
  const controls = [...theme.querySelectorAll("button, input")];
  const priorDisabled = controls.map((control) => control.disabled);
  controls.forEach((control) => { control.disabled = true; });
  try {
    const result = await chrome.runtime.sendMessage({
      type: "applyAiGroup", snapshotId: aiPrepared.snapshot.id, groupIndex: Number(theme.dataset.groupIndex),
      action: applyAction, name, pageIds
    });
    if (version !== aiVersion) return;
    if (!result?.ok) throw new Error(result?.reason || "应用未完成。");
    theme.querySelector(`[data-ai-action="${applyAction}"]`).dataset.applied = "true";
    feedback.textContent = `${applyAction === "save" ? "已保存工作区" : "已建立标签组"} · ${result.count} 页`;
    feedback.classList.remove("is-error");
    await loadDashboard();
  } catch (error) {
    if (version === aiVersion) { feedback.textContent = error.message; feedback.classList.add("is-error"); }
  } finally {
    confirmation.hidden = true;
    controls.forEach((control, index) => { control.disabled = priorDisabled[index] || control.dataset.applied === "true"; });
  }
});
$("#settings").addEventListener("click", () => chrome.runtime.openOptionsPage());

connectLiveUI(loadDashboard, (error) => setFeedback(error.message || "无法同步页面记忆", true));
loadDashboard().catch((error) => setFeedback(error.message || "无法读取页面记忆", true));

$("#nav-resources").addEventListener("click", () => loadDashboard().catch(error => setFeedback(error.message, true)));
