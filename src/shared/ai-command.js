// Local intent routing for the natural-language command bar. The parser stays
// deterministic so common actions work offline and never need a model call.
const SAVE_WORKSPACE = /(保存|存为|存成|收藏|归档).*(工作区|窗口|标签组|会话)|(工作区|窗口).*(保存|存为|存成)/;
const RESTORE_RECENT = /(恢复|找回|还原|重新打开).*(刚才|最近|上一个|刚|之前)/;
const SUSPEND_IDLE = /(休眠|睡眠|挂起|释放|回收).*(闲置|空闲|所有|全部|后台|其他|不用)|(闲置|空闲|不用).*(休眠|睡眠|挂起|释放)/;
const SUSPEND_FROZEN = /(接管|休眠|释放|回收).*(冻结|睡眠标签|睡眠页)|(冻结|睡眠标签|睡眠页).*(接管|休眠|释放)/;
const SUSPEND_CURRENT = /(休眠|睡眠|挂起).*(当前|这个|此页|本页)/;
const ORGANIZE = /(整理|分组|归类|分类|主题|重复|合并)/;
const FIND = /(找|查找|搜索|打开|帮我找)/;

export const AI_COMMAND_EXAMPLES = Object.freeze([
  "休眠所有闲置页面",
  "接管所有冻结页面",
  "恢复刚才那个页面",
  "找昨天那篇 React 文章",
  "按主题整理这些页面",
  "保存当前窗口为工作区"
]);

function findQuery(text) {
  return text.replace(/^(请|帮我|帮忙)?\s*(帮我找|找|查找|搜索|打开)\s*(一下)?\s*/i, "").trim();
}

function workspaceName(text) {
  const match = text.match(/(?:为|叫|命名(?:为)?)\s*[“"']?([^”"']+?)[”"']?\s*$/);
  const name = match ? match[1].trim().slice(0, 80) : "";
  return /^(工作区|窗口|标签组|会话)$/.test(name) ? "" : name;
}

export function parseAiCommand(value) {
  const text = String(value || "").trim();
  if (!text) return { intent: "help" };
  if (SAVE_WORKSPACE.test(text)) return { intent: "save-workspace", name: workspaceName(text), allWindows: /(所有|全部|每个)窗口/.test(text) };
  if (RESTORE_RECENT.test(text)) return { intent: "restore-recent" };
  if (SUSPEND_FROZEN.test(text)) return { intent: "suspend-frozen" };
  if (SUSPEND_IDLE.test(text)) return { intent: "suspend-idle" };
  if (SUSPEND_CURRENT.test(text)) return { intent: "suspend-current" };
  if (ORGANIZE.test(text)) return { intent: "organize", request: text };
  if (FIND.test(text)) {
    const query = findQuery(text);
    return query ? { intent: "find", query } : { intent: "help" };
  }
  return { intent: "help" };
}
