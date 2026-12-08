import test from "node:test";
import assert from "node:assert/strict";
import { pageAction, pageActionButton } from "../src/shared/page-actions.js";

test("each ordinary page keeps a manual action including active or frozen pages", () => {
  for (const extra of [{ active: true }, { frozen: true, status: "protected" }, { status: "live" }]) {
    assert.equal(pageAction({ id: 1, url: "https://example.test", ...extra }).disabled, false);
  }
  assert.equal(pageAction({ suspended: true }).action, "restore");
});
test("unavailable pages expose reasons and URL attributes cannot inject markup", () => {
  for (const extra of [{ loading: true }, { incognito: true }, { temporarilyProtected: true }]) {
    assert.ok(pageAction({ id: 1, url: "https://example.test", ...extra }).reason);
  }
  assert.match(pageActionButton({ id: 1, url: 'https://example.test/?x="<b>' }), /&quot;&lt;b&gt;/);
});
