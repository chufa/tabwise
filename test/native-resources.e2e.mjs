import assert from "node:assert/strict";
import { mkdtemp, mkdir, cp, readFile, writeFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

const root = await mkdtemp(path.join(os.tmpdir(), "tabwise-native-e2e-"));
const extension = path.join(root, "extension"), profile = path.join(root, "profile");
const install = (id) => execFileSync("python3", ["native/install.py", "--home", path.join(root, "home"),
  "--user-data-dir", profile, "--extension-id", id], { stdio: "pipe" });
let context;
try {
  await mkdir(extension);
  for (const file of ["src", "assets", "manifest.json"]) await cp(path.resolve(file), path.join(extension, file), { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(extension, "manifest.json"), "utf8"));
  // Grant in a disposable package/profile, then retain that grant with the
  // actual optional manifest. The product manifest and real profile are unchanged.
  await writeFile(path.join(extension, "manifest.json"), JSON.stringify({ ...manifest,
    permissions: [...manifest.permissions, "nativeMessaging"], optional_permissions: manifest.optional_permissions.filter((item) => item !== "nativeMessaging") }));
  const launch = () => chromium.launchPersistentContext(profile, { channel: "msedge", headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
  context = await launch();
  const first = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 15000 });
  assert.equal(await first.evaluate(() => chrome.permissions.contains({ permissions: ["nativeMessaging"] })), true);
  const testId = new URL(first.url()).host;
  await context.close(); context = undefined;
  // Chromium's DIR_USER_NATIVE_MESSAGING follows this disposable user-data
  // directory; the real user's registration and whitelist are never touched.
  install(testId);
  await writeFile(path.join(extension, "manifest.json"), JSON.stringify(manifest));
  context = await launch();
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 15000 });
  const control = await context.newPage();
  await control.goto(`chrome-extension://${new URL(worker.url()).host}/src/sidepanel/sidepanel.html#resources`);
  await control.locator('[data-native-action="enable"]').waitFor();
  await control.locator('[data-native-action="enable"]').click();
  await control.locator("[data-native-cpu]").filter({ hasText: "%" }).waitFor({ timeout: 15000 });
  assert.match(await control.locator("[data-native-memory]").textContent(), /MiB|GiB/);
  const snapshot = await control.evaluate(() => chrome.runtime.sendMessage({ type: "getBrowserResourceStats", force: true }));
  assert.equal(snapshot.state, "ready", JSON.stringify(snapshot));
  assert.ok(snapshot.stats.memoryFootprintBytes > 0);
  const cdp = await context.browser().newBrowserCDPSession();
  const processes = await cdp.send("SystemInfo.getProcessInfo");
  assert.equal(snapshot.stats.browserPid, processes.processInfo.find((item) => item.type === "browser").id,
    "the host must sample the calling browser instance, not the user's other Edge instance");
  console.log(`Native resources PASS: Edge ${context.browser().version()}, real stdio host, browser CPU/footprint, UI metrics and exact browser-process ownership`);
} finally {
  await context?.close();
  await rm(root, { recursive: true, force: true });
}
