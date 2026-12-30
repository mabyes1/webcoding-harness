(function () {
  "use strict";

  const REQUIRED_HOST = "gemini.google.com";
  const REQUIRED_SERVER_NAME = "Webcoding Harness!";
  const STORAGE_KEY = "geminiAutoApprove";
  const MAX_CARD_TEXT_LEN = 60000;
  const HEADER_CHECK_LEN = 1600;
  const CLICK_COOLDOWN_MS = 1200;
  const VERIFY_DOM_CLICK_MS = 550;
  const VERIFY_REAL_CLICK_MS = 650;
  const SCAN_DEBOUNCE_MS = 120;
  const FALLBACK_POLL_MS = 1000;

  const PROMPT_RE = /(?:允許\s*Gemini\s*(?:使用|存取)|允许\s*Gemini\s*(?:使用|访问)|選擇允許\s*Gemini|allow\s+gemini\s+to\s+(?:use|access)|allow\s+this\s+tool)/i;
  const ALWAYS_ALLOW_RE = /^(?:一律允許|一律核准|總是允許|始终允许|always\s+allow|always\s+approve)(?:這項工具|此工具|\s+this\s+tool)?$/i;
  const ALLOW_ONCE_RE = /^(?:允許一次|本次允許|僅這次允許|僅本次允許|允許|核准|允许一次|允许|allow\s+once|allow|approve)$/i;
  const REJECT_BTN_RE = /(?:取消|拒絕|不允許|不要|刪除|移除|關閉|cancel|deny|decline|don['’]t\s+allow|reject|delete|remove|close)/i;
  const ICON_SELECTOR = "mat-icon, svg, [aria-hidden='true'], .mat-icon, .google-symbols, .material-icons, .material-symbols-outlined, .material-symbols-rounded";

  function normalizeText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  /**
   * Verifies that a container's text belongs specifically to a Gemini MCP
   * approval card for Webcoding Harness!, not another server or chat thread.
   */
  function isApprovalPromptText(text) {
    const cleaned = normalizeText(text);
    if (cleaned.length < 16 || cleaned.length > MAX_CARD_TEXT_LEN) return false;
    // Large tool calls (e.g. apply_patch) can include big payload previews below the header,
    // so verify the server name & prompt within the leading header window.
    const header = cleaned.slice(0, HEADER_CHECK_LEN);
    if (!header.includes(REQUIRED_SERVER_NAME)) return false;
    return PROMPT_RE.test(header);
  }

  /**
   * Picks the best safe approval button from candidate descriptors.
   * Prefers "一律允許" / "Always allow", then falls back to "允許" / "Allow".
   */
  function pickApproveButton(candidates) {
    const list = Array.isArray(candidates) ? candidates : [];
    let fallback = null;
    for (const item of list) {
      if (!item || item.visible === false || item.disabled === true) continue;
      const label = normalizeText(item.text);
      if (!label || label.length > 32) continue;
      if (REJECT_BTN_RE.test(label)) continue;
      if (ALWAYS_ALLOW_RE.test(label)) return item;
      if (!fallback && ALLOW_ONCE_RE.test(label)) fallback = item;
    }
    return fallback;
  }

  function extractCleanButtonText(el) {
    if (!el) return "";
    try {
      const clone = el.cloneNode(true);
      for (const icon of clone.querySelectorAll(ICON_SELECTOR)) icon.remove();
      const text = normalizeText(clone.textContent || "");
      if (text) return text;
    } catch (_) {
      // Fall back to raw text if cloning fails.
    }
    return normalizeText(el.innerText || el.textContent || el.getAttribute?.("aria-label") || "");
  }

  function extractPromptSummary(text) {
    const cleaned = normalizeText(text);
    const zhMatch = cleaned.match(/允許\s*Gemini\s*(?:使用|存取)\s*([^？?。\n]{1,60})/);
    if (zhMatch) return zhMatch[1].replace(/\s*[嗎吗]$/, "").trim();
    const enMatch = cleaned.match(/allow\s+gemini\s+to\s+(?:use|access)\s+([^?.\n]{1,60})/i);
    if (enMatch) return enMatch[1].trim();
    return "";
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      REQUIRED_HOST,
      REQUIRED_SERVER_NAME,
      isApprovalPromptText,
      pickApproveButton,
      extractPromptSummary,
    };
  }

  // Stop here when loaded in Node unit tests.
  if (typeof window === "undefined" || typeof document === "undefined" || typeof chrome === "undefined" || !chrome.storage) {
    return;
  }
  if (location.hostname !== REQUIRED_HOST) return;
  if (window.__wchGeminiAutoApproveInstalled) return;
  window.__wchGeminiAutoApproveInstalled = true;

  let enabled = false;
  let lastClickAt = 0;
  let scanTimer = null;
  let observer = null;
  let pollTimer = null;
  const clickedButtons = new WeakSet();

  function isVisible(el) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled) return true;
    if (el.getAttribute("aria-disabled") === "true") return true;
    return false;
  }

  function isInsideChatProse(el) {
    return Boolean(
      el && el.closest("pre, code, textarea, [contenteditable='true'], user-query, .query-text")
    );
  }

  function isTooBroadContainer(node) {
    if (!node || node === document.body || node === document.documentElement) return true;
    if (node.tagName === "MAIN" || node.getAttribute?.("role") === "main") return true;
    if (node.querySelectorAll("user-query").length > 0) return true;
    if (node.querySelectorAll("model-response").length > 1) return true;
    return false;
  }

  function findEnclosingApprovalCard(startEl) {
    let node = startEl;
    for (let depth = 0; depth < 14 && node && !isTooBroadContainer(node); depth++) {
      const text = normalizeText(node.innerText || node.textContent || "");
      if (text.length > MAX_CARD_TEXT_LEN) break;
      if (isApprovalPromptText(text)) {
        const buttons = collectButtonDescriptors(node);
        const chosen = pickApproveButton(buttons);
        if (chosen && !clickedButtons.has(chosen.element)) return { card: node, button: chosen.element, text };
      }
      node = node.parentElement;
    }
    return null;
  }

  function collectButtonDescriptors(root) {
    const nodes = root.querySelectorAll("button, [role='button']");
    const result = [];
    for (const el of nodes) {
      if (isInsideChatProse(el)) continue;
      result.push({
        element: el,
        text: extractCleanButtonText(el),
        visible: isVisible(el),
        disabled: isDisabled(el),
      });
    }
    return result;
  }

  function findPendingApproval() {
    // Fast path: anchor on the Angular disclosure/text container observed in Gemini Web.
    const anchors = document.querySelectorAll(".body-row--disclosure, .text-container, [role='dialog'], [role='alertdialog']");
    for (const anchor of anchors) {
      if (isInsideChatProse(anchor) || !isVisible(anchor)) continue;
      const anchorText = normalizeText(anchor.innerText || anchor.textContent || "");
      if (!anchorText.includes(REQUIRED_SERVER_NAME) && !PROMPT_RE.test(anchorText)) continue;
      const match = findEnclosingApprovalCard(anchor);
      if (match && !clickedButtons.has(match.button)) {
        return match;
      }
    }

    // Fallback path: scan visible approve-labeled buttons directly and walk up to their card.
    const allButtons = document.querySelectorAll("button, [role='button']");
    for (const btn of allButtons) {
      if (clickedButtons.has(btn) || isInsideChatProse(btn) || !isVisible(btn) || isDisabled(btn)) continue;
      const label = extractCleanButtonText(btn);
      if (!ALWAYS_ALLOW_RE.test(label) && !ALLOW_ONCE_RE.test(label)) continue;
      const match = findEnclosingApprovalCard(btn.parentElement || btn);
      if (match && !clickedButtons.has(match.button)) {
        return match;
      }
    }
    return null;
  }

  function dispatchDomClick(button) {
    const rect = button.getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    const common = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0 };
    try {
      if (typeof PointerEvent === "function") {
        button.dispatchEvent(new PointerEvent("pointerdown", { ...common, pointerType: "mouse", isPrimary: true, buttons: 1 }));
      }
      button.dispatchEvent(new MouseEvent("mousedown", { ...common, buttons: 1 }));
      if (typeof PointerEvent === "function") {
        button.dispatchEvent(new PointerEvent("pointerup", { ...common, pointerType: "mouse", isPrimary: true, buttons: 0 }));
      }
      button.dispatchEvent(new MouseEvent("mouseup", { ...common, buttons: 0 }));
    } catch (_) {
      // Ignore synthetic event constructor failures.
    }
    button.click();
  }

  function isButtonStillPending(button) {
    return Boolean(button && button.isConnected && isVisible(button) && !isDisabled(button));
  }

  async function attemptRealClickFallback(button, prompt) {
    try {
      button.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    } catch (_) {
      // Ignore scroll failures.
    }
    const rect = button.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      chrome.runtime.sendMessage({ type: "gemini_auto_approve_event", outcome: "blocked", prompt, error: "offscreen" }).catch(() => undefined);
      return;
    }
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    const resp = await chrome.runtime.sendMessage({
      type: "gemini_auto_approve_real_click",
      x,
      y,
      prompt,
    }).catch(() => null);

    if (!resp || !resp.ok) {
      chrome.runtime.sendMessage({
        type: "gemini_auto_approve_event",
        outcome: "blocked",
        prompt,
        error: (resp && resp.error) || "real_click_failed",
      }).catch(() => undefined);
      return;
    }

    setTimeout(() => {
      const stillActive = isButtonStillPending(button);
      chrome.runtime.sendMessage({
        type: "gemini_auto_approve_event",
        outcome: stillActive ? "blocked" : "clicked",
        method: "debugger",
        prompt,
        error: stillActive ? "still_pending" : "",
      }).catch(() => undefined);
    }, VERIFY_REAL_CLICK_MS);
  }

  function scanNow() {
    if (!enabled) return;
    if (Date.now() - lastClickAt < CLICK_COOLDOWN_MS) return;

    const match = findPendingApproval();
    if (!match) return;

    const { button, text } = match;
    if (button.dataset.wchAutoClicked === "1") return;

    clickedButtons.add(button);
    button.dataset.wchAutoClicked = "1";
    lastClickAt = Date.now();

    const prompt = extractPromptSummary(text);
    try {
      dispatchDomClick(button);
    } catch (_) {
      attemptRealClickFallback(button, prompt);
      return;
    }

    // Verify whether Gemini Web accepted the synthetic DOM click.
    setTimeout(() => {
      if (!isButtonStillPending(button)) {
        chrome.runtime.sendMessage({
          type: "gemini_auto_approve_event",
          outcome: "clicked",
          method: "dom",
          prompt,
        }).catch(() => undefined);
        return;
      }
      // Synthetic click was ignored (likely event.isTrusted): escalate to a real CDP click.
      attemptRealClickFallback(button, prompt);
    }, VERIFY_DOM_CLICK_MS);
  }

  function scheduleScan() {
    if (!enabled) return;
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scanNow, SCAN_DEBOUNCE_MS);
  }

  function startWatching() {
    if (!observer) {
      observer = new MutationObserver(scheduleScan);
      observer.observe(document.documentElement || document.body, {
        childList: true,
        subtree: true,
      });
    }
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        if (enabled) scanNow();
      }, FALLBACK_POLL_MS);
    }
    scheduleScan();
  }

  function stopWatching() {
    clearTimeout(scanTimer);
    scanTimer = null;
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function applyEnabled(nextEnabled) {
    const flag = Boolean(nextEnabled);
    if (flag === enabled) {
      if (flag) scheduleScan();
      return;
    }
    enabled = flag;
    if (enabled) startWatching();
    else stopWatching();
  }

  chrome.storage.local.get({ [STORAGE_KEY]: { enabled: false } }).then((stored) => {
    const data = stored[STORAGE_KEY] || {};
    applyEnabled(Boolean(data.enabled));
  }).catch(() => undefined);

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local" || !changes[STORAGE_KEY]) return;
    const next = changes[STORAGE_KEY].newValue || {};
    applyEnabled(Boolean(next.enabled));
  });
})();
