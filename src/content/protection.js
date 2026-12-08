(() => {
  const state = globalThis.__tabwiseProtectionState ||= {
    dirty: typeof dirty === "boolean" && dirty,
    upload: typeof upload === "boolean" && upload,
    media: typeof media === "boolean" && media
  };
  let runtimeAvailable = true;

  function report() {
    if (!runtimeAvailable) return;
    try {
      if (!chrome.runtime?.id) {
        runtimeAvailable = false;
        return;
      }
      chrome.runtime.sendMessage({
        type: "pageProtection",
        state: {
          ready: true,
          dirty: state.dirty,
          upload: state.upload,
          media: state.media,
          url: location.href
        }
      }, () => {
        try {
          // Reading lastError acknowledges a failed callback delivery after an extension reload.
          if (chrome.runtime.lastError) runtimeAvailable = false;
        } catch {
          runtimeAvailable = false;
        }
      });
    } catch {
      // An older content script can remain in a page after its extension reloads.
      runtimeAvailable = false;
    }
  }

  function markDirty(event) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.matches("input, textarea, select, [contenteditable='true']")) {
      state.dirty = true;
      if (target.matches("input[type='file']")) state.upload = true;
      state.report();
    }
  }

  state.report = report;
  if (!state.listening) {
    state.listening = true;
    document.addEventListener("input", markDirty, true);
    document.addEventListener("change", markDirty, true);
    document.addEventListener("play", () => { state.media = true; state.report(); }, true);
    document.addEventListener("pause", () => { state.media = false; state.report(); }, true);
    document.addEventListener("ended", () => { state.media = false; state.report(); }, true);
  }
  state.report();
})();
