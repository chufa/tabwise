import test from "node:test";
import assert from "node:assert/strict";
import { parseAiCommand } from "../src/shared/ai-command.js";

test("routes common natural-language actions without a model call", () => {
  assert.deepEqual(parseAiCommand("休眠所有闲置页面"), { intent: "suspend-idle" });
  assert.deepEqual(parseAiCommand("把不用的页面休眠掉"), { intent: "suspend-idle" });
  assert.deepEqual(parseAiCommand("休眠当前页"), { intent: "suspend-current" });
  assert.deepEqual(parseAiCommand("接管所有冻结页面"), { intent: "suspend-frozen" });
  assert.deepEqual(parseAiCommand("休眠所有冻结页面"), { intent: "suspend-frozen" });
  assert.deepEqual(parseAiCommand("恢复刚才那个页面"), { intent: "restore-recent" });
  assert.deepEqual(parseAiCommand("按主题整理这些页面"), { intent: "organize", request: "按主题整理这些页面" });
  assert.deepEqual(parseAiCommand("保存当前窗口为工作区"), { intent: "save-workspace", name: "", allWindows: false });
  assert.deepEqual(parseAiCommand("保存当前窗口为“研究资料”"), { intent: "save-workspace", name: "研究资料", allWindows: false });
  assert.deepEqual(parseAiCommand("保存所有窗口为工作区"), { intent: "save-workspace", name: "", allWindows: true });
});

test("extracts a local search query and falls back to help", () => {
  assert.deepEqual(parseAiCommand("找昨天那篇 React 文章"), { intent: "find", query: "昨天那篇 React 文章" });
  assert.deepEqual(parseAiCommand("打开 GitHub"), { intent: "find", query: "GitHub" });
  assert.deepEqual(parseAiCommand("搜索 性能优化"), { intent: "find", query: "性能优化" });
  assert.deepEqual(parseAiCommand(""), { intent: "help" });
  assert.deepEqual(parseAiCommand("你好"), { intent: "help" });
});
