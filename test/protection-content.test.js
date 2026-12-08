import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const script = readFileSync(new URL("../src/content/protection.js", import.meta.url), "utf8");

test("page protection reporter ignores invalidated extension contexts", () => {
  const listeners = new Map();
  const context = {
    chrome: { runtime: { id: "tabwise", sendMessage: () => { throw new Error("Extension context invalidated."); } } },
    document: { addEventListener: (type, listener) => listeners.set(type, listener) },
    location: { href: "https://example.test/" },
    Element: class {}
  };
  assert.doesNotThrow(() => vm.runInNewContext(script, context));
  assert.equal(listeners.size, 5);
});

test("page protection uses callback messaging so invalidated requests cannot reject later", () => {
  let callbacks = 0;
  const context = {
    chrome: { runtime: { id: "tabwise", lastError: { message: "Extension context invalidated." },
      sendMessage: (...args) => { const callback = args.at(-1); if (typeof callback === "function") { callbacks++; callback(); } } } },
    document: { addEventListener() {} }, location: { href: "https://example.test/" }, Element: class {}
  };
  vm.runInNewContext(script, context);
  assert.equal(callbacks, 1);
});

test("reinjection preserves dirty edits and does not register duplicate page listeners", () => {
  const listeners = new Map();
  const reports = [];
  let registrations = 0;
  class Element { matches() { return true; } }
  const context = vm.createContext({
    chrome: { runtime: { id: "tabwise", sendMessage: (message, callback) => { reports.push(message.state); callback(); } } },
    document: { addEventListener: (type, listener) => { registrations++; listeners.set(type, listener); } },
    location: { href: "https://example.test/" }, Element
  });
  vm.runInContext(script, context);
  listeners.get("input")({ target: new Element() });
  assert.equal(reports.at(-1).dirty, true);
  vm.runInContext(script, context);
  assert.equal(registrations, 5);
  assert.equal(reports.at(-1).dirty, true);
});

test("reinjection reconnects an invalidated reporter without losing protection", () => {
  const reports = [];
  const runtime = { id: "tabwise", lastError: { message: "Extension context invalidated." },
    sendMessage: (message, callback) => { reports.push(message.state); callback(); } };
  const context = vm.createContext({ chrome: { runtime }, document: { addEventListener() {} },
    location: { href: "https://example.test/" }, Element: class {} });
  vm.runInContext(script, context);
  runtime.lastError = undefined;
  vm.runInContext(script, context);
  assert.equal(reports.length, 2);
  assert.equal(reports.at(-1).ready, true);
});

test("upgrading an existing legacy script retains known unsaved edits and media protection", () => {
  const reports = [];
  const context = vm.createContext({
    chrome: { runtime: { id: "tabwise", sendMessage: (message, callback) => { reports.push(message.state); callback(); } } },
    document: { addEventListener() {} }, location: { href: "https://example.test/" }, Element: class {}
  });
  vm.runInContext("let dirty = true; let upload = false; let media = true;", context);
  vm.runInContext(script, context);
  assert.equal(reports.at(-1).dirty, true);
  assert.equal(reports.at(-1).media, true);
});
