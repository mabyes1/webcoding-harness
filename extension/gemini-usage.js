"use strict";

// Tracks Gemini usage limits (e.g. Current usage / Weekly limit) per Google
// account (/u/N/ or default) by passively reading open Gemini usage tabs and,
// when requested, briefly opening a background tab to read the latest numbers.

const GEMINI_HOST = "gemini.google.com";
const GEMINI_ORIGIN = `https://${GEMINI_HOST}`;
const GEMINI_URL_PATTERN = `${GEMINI_ORIGIN}/*`;
const GEMINI_USAGE_STORAGE_KEY = "geminiUsageState";
const GEMINI_USAGE_ALARM = "gemini-usage-refresh";
const GEMINI_USAGE_POLL_TIMEOUT_MS = 14_000;
const GEMINI_USAGE_POLL_INTERVAL_MS = 350;
const GEMINI_USAGE_VALID_INTERVALS = [0, 5, 15, 30];

const usageInFlight = new Map();
const internalUsageTabIds = new Set();
let creatingInternalUsageTab = 0;

/**
 * Returns "u/<index>" or "default" for Gemini web URLs, or null otherwise.
 */
function parseGeminiAccountKey(url) {
  let parsed;
  try {
    parsed = new URL(String(url || ""));
  } catch (_) {
    return null;
  }
  if (parsed.hostname !== GEMINI_HOST) return null;
  const match = parsed.pathname.match(/^\/u\/(\d+)(?:\/|$)/);
  return match ? `u/${match[1]}` : "default";
}

function isGeminiUsageUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url || ""));
  } catch (_) {
    return false;
  }
  return parsed.hostname === GEMINI_HOST && /^(?:\/u\/\d+)?\/usage(?:\/|$)/.test(parsed.pathname);
}

function buildGeminiUsageUrl(accountKey) {
  const match = String(accountKey || "").match(/^u\/(\d+)$/);
  return match ? `${GEMINI_ORIGIN}/u/${match[1]}/usage` : `${GEMINI_ORIGIN}/usage`;
}

function isInternalGeminiUsageTab(tab) {
  if (!tab) return false;
  if (internalUsageTabIds.has(tab.id)) return true;
  if (creatingInternalUsageTab > 0 && isGeminiUsageUrl(tab.pendingUrl || tab.url || "")) return true;
  return false;
}

/**
 * Pure line parser shared by both the DOM fallback and unit tests.
 */
function parseGeminiUsageLines(lines, options = {}) {
  const cleaned = (Array.isArray(lines) ? lines : [])
    .map((line) => String(line || "").replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const planRegex = /^(PRO|ULTRA|PLUS|FREE|ADVANCED|AI PRO|AI ULTRA|AI PLUS|BUSINESS|ENTERPRISE)$/i;
  const percentRegex = /(\d{1,3}(?:\.\d+)?)\s*%/;
  const resetRegex = /(?:重設|重置|reset|refresh|renew|リセット|초기화|\b\d{1,2}:\d{2}\b)/i;
  const updatedRegex = /(?:剛才更新|剛剛更新|更新於|分鐘前|小時前|updated|just now|mins?\s+ago|hours?\s+ago)/i;
  const ignoreLabelRegex = /^(?:已使用|used|用量限制|usage limits|瞭解詳情|learn more)$/i;

  let plan = options.plan || "";
  let updatedText = options.updatedText || "";

  for (const line of cleaned) {
    if (!plan && planRegex.test(line)) plan = line.toUpperCase();
    if (!updatedText && line.length <= 40 && updatedRegex.test(line) && !percentRegex.test(line) && !resetRegex.test(line)) {
      updatedText = line;
    }
  }

  const pctIndices = [];
  for (let i = 0; i < cleaned.length; i++) {
    if (percentRegex.test(cleaned[i]) && cleaned[i].length <= 48) pctIndices.push(i);
  }

  const items = [];
  for (let k = 0; k < pctIndices.length; k++) {
    const idx = pctIndices[k];
    const prevPct = k > 0 ? pctIndices[k - 1] : -1;
    const nextPct = k + 1 < pctIndices.length ? pctIndices[k + 1] : cleaned.length;
    const pctMatch = cleaned[idx].match(percentRegex);
    if (!pctMatch) continue;
    const percent = Math.max(0, Math.min(100, Math.round(Number(pctMatch[1]))));
    const percentText = cleaned[idx];

    let label = "";
    let resetText = "";

    // Look backwards from this percentage line (not crossing previous percentage).
    for (let i = idx - 1; i > prevPct && i >= idx - 4; i--) {
      const candidate = cleaned[i];
      if (planRegex.test(candidate) || updatedRegex.test(candidate) || ignoreLabelRegex.test(candidate)) continue;
      if (candidate.length > 60) continue;
      if (!resetText && resetRegex.test(candidate)) {
        resetText = candidate;
        continue;
      }
      if (!label && !resetRegex.test(candidate)) {
        label = candidate;
        break;
      }
    }

    // Look forwards up to the next percentage line for a reset line if still missing.
    if (!resetText) {
      for (let i = idx + 1; i < nextPct && i <= idx + 2; i++) {
        const candidate = cleaned[i];
        if (resetRegex.test(candidate) && candidate.length <= 60) {
          resetText = candidate;
          break;
        }
      }
    }

    items.push({
      label: label || (k === 0 ? "Current usage" : `Limit ${k + 1}`),
      percent,
      percentText,
      resetText,
    });
  }

  return { plan, updatedText, items };
}

/**
 * Self-contained DOM extractor injected into Gemini usage tabs.
 * Must not reference outer-scope functions because Chrome serializes it standalone.
 */
function extractGeminiUsageInPage() {
  try {
    if (location.hostname === "accounts.google.com") {
      return { status: "signed_out", url: location.href };
    }

    const BLOCK_TAGS = new Set([
      "DIV", "P", "H1", "H2", "H3", "H4", "H5", "H6",
      "LI", "UL", "OL", "SECTION", "ARTICLE", "HEADER", "FOOTER",
      "MAIN", "TR", "DT", "DD", "TABLE", "BLOCKQUOTE",
    ]);
    const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "SVG", "MAT-ICON", "BUTTON"]);
    const PLAN_RE = /^(PRO|ULTRA|PLUS|FREE|ADVANCED|AI PRO|AI ULTRA|AI PLUS|BUSINESS|ENTERPRISE)$/i;
    const PCT_RE = /(\d{1,3}(?:\.\d+)?)\s*%/;
    const RESET_RE = /(?:重設|重置|reset|refresh|renew|リセット|초기화|\b\d{1,2}:\d{2}\b)/i;
    const UPDATED_RE = /(?:剛才更新|剛剛更新|更新於|分鐘前|小時前|updated|just now|mins?\s+ago|hours?\s+ago)/i;
    const IGNORE_LABEL_RE = /^(?:已使用|used|用量限制|usage limits|瞭解詳情|learn more)$/i;

    const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
      return el.getClientRects().length > 0;
    };

    const collectLines = (root) => {
      const lines = [];
      let current = "";
      const flush = () => {
        const text = clean(current);
        if (text) lines.push(text);
        current = "";
      };
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          current += node.nodeValue || "";
          return;
        }
        if (node.nodeType !== 1) return;
        const tag = node.tagName;
        if (SKIP_TAGS.has(tag)) return;
        if (node.getAttribute("aria-hidden") === "true") return;
        if (!isVisible(node)) return;
        if (tag === "BR") {
          flush();
          return;
        }
        const isBlock = BLOCK_TAGS.has(tag);
        if (isBlock) flush();
        for (const child of node.childNodes) walk(child);
        if (isBlock) flush();
      };
      walk(root);
      flush();
      return lines;
    };

    const main = document.querySelector("main, [role='main']") || document.body;
    const h1 = main.querySelector("h1") || document.querySelector("h1");
    const scope = (h1 && (h1.closest("main, [role='main']") || h1.parentElement?.parentElement)) || main;

    // 1. Detect plan badge near h1, or fallback to account button aria-label.
    let plan = "";
    const headerRoots = [h1?.parentElement, h1?.parentElement?.parentElement].filter(Boolean);
    for (const root of headerRoots) {
      for (const el of root.querySelectorAll("span, div, p")) {
        if (!isVisible(el) || el.contains(h1)) continue;
        const text = clean(el.textContent);
        if (PLAN_RE.test(text)) {
          plan = text.toUpperCase();
          break;
        }
      }
      if (plan) break;
    }
    if (!plan) {
      const acctLink = document.querySelector('a[aria-label*="Google"]');
      const acctLabel = acctLink?.getAttribute("aria-label") || "";
      const m = acctLabel.match(/\b(Ultra|Pro|Plus|Advanced)\b/i);
      if (m) plan = m[1].toUpperCase();
    }

    // 2. Find visible leaf-most percentage elements inside main usage scope.
    const rawPctEls = [];
    for (const el of scope.querySelectorAll("span, div, p, strong, b, dd, td")) {
      if (el.closest("nav, aside, button, script, style, [aria-hidden='true']")) continue;
      if (!isVisible(el)) continue;
      const text = clean(el.textContent);
      if (!text || text.length > 44 || !PCT_RE.test(text)) continue;
      rawPctEls.push(el);
    }
    const pctEls = rawPctEls.filter((el) => !rawPctEls.some((other) => other !== el && el.contains(other)));

    const cards = [];
    const seenCards = new Set();
    for (const pctEl of pctEls) {
      let card = pctEl;
      let parent = pctEl.parentElement;
      while (parent && parent !== scope && parent !== document.body) {
        if (h1 && parent.contains(h1)) break;
        if (parent.querySelector('a[href*="support.google.com"]')) break;
        const pctCount = pctEls.filter((el) => parent.contains(el)).length;
        if (pctCount > 1) break;
        const parentTextLen = clean(parent.textContent).length;
        if (parentTextLen > 280) break;
        card = parent;
        parent = parent.parentElement;
      }
      if (seenCards.has(card)) continue;
      seenCards.add(card);
      cards.push(card);
    }

    const items = [];
    for (const card of cards) {
      const lines = collectLines(card);
      let percentLine = "";
      let percent = null;
      for (const line of lines) {
        const m = line.match(PCT_RE);
        if (m) {
          percentLine = line;
          percent = Math.max(0, Math.min(100, Math.round(Number(m[1]))));
          break;
        }
      }
      if (percent === null) {
        const bar = card.querySelector('[role="progressbar"][aria-valuenow]');
        const val = bar ? Number(bar.getAttribute("aria-valuenow")) : NaN;
        if (Number.isFinite(val)) {
          percent = Math.max(0, Math.min(100, Math.round(val)));
          percentLine = `${percent}%`;
        }
      }
      if (percent === null) continue;

      let resetText = "";
      let label = "";
      for (const line of lines) {
        if (line === percentLine) continue;
        if (IGNORE_LABEL_RE.test(line)) continue;
        if (!resetText && RESET_RE.test(line)) {
          resetText = line;
          continue;
        }
        if (!label) label = line;
      }

      items.push({
        label: label || `Limit ${items.length + 1}`,
        percent,
        percentText: percentLine,
        resetText,
      });
    }

    // 3. Detect "Updated just now" text.
    let updatedText = "";
    const scopeLines = collectLines(scope);
    for (const line of scopeLines) {
      if (line.length <= 40 && UPDATED_RE.test(line) && !PCT_RE.test(line) && !RESET_RE.test(line)) {
        updatedText = line;
        break;
      }
    }

    if (items.length === 0) {
      const h1Text = clean(h1?.textContent || "");
      const startIdx = h1Text ? Math.max(0, scopeLines.findIndex((l) => l === h1Text)) : 0;
      const tail = scopeLines.slice(startIdx);
      for (let i = 0; i < tail.length; i++) {
        const m = tail[i].match(PCT_RE);
        if (!m || tail[i].length > 48) continue;
        const percent = Math.max(0, Math.min(100, Math.round(Number(m[1]))));
        let label = "";
        let resetText = "";
        for (let j = i - 1; j >= Math.max(0, i - 3); j--) {
          if (PCT_RE.test(tail[j])) break;
          if (IGNORE_LABEL_RE.test(tail[j]) || PLAN_RE.test(tail[j]) || UPDATED_RE.test(tail[j])) continue;
          if (!resetText && RESET_RE.test(tail[j])) resetText = tail[j];
          else if (!label) {
            label = tail[j];
            break;
          }
        }
        if (!resetText && i + 1 < tail.length && RESET_RE.test(tail[i + 1])) resetText = tail[i + 1];
        items.push({ label: label || `Limit ${items.length + 1}`, percent, percentText: tail[i], resetText });
      }
    }

    return {
      status: items.length > 0 ? "ok" : "loading",
      plan,
      updatedText,
      items,
      url: location.href,
    };
  } catch (error) {
    return { status: "error", error: String(error && error.message || error) };
  }
}

async function loadUsageStore() {
  const stored = await chrome.storage.local.get({
    [GEMINI_USAGE_STORAGE_KEY]: {
      accounts: {},
      lastAccountKey: null,
      autoRefreshMinutes: 0,
    },
  });
  const data = stored[GEMINI_USAGE_STORAGE_KEY] || {};
  return {
    accounts: data.accounts && typeof data.accounts === "object" ? data.accounts : {},
    lastAccountKey: data.lastAccountKey || null,
    autoRefreshMinutes: GEMINI_USAGE_VALID_INTERVALS.includes(data.autoRefreshMinutes) ? data.autoRefreshMinutes : 0,
  };
}

async function saveUsageStore(store) {
  await chrome.storage.local.set({ [GEMINI_USAGE_STORAGE_KEY]: store });
  chrome.runtime.sendMessage({
    type: "gemini_usage_updated",
    state: buildUsagePublicState(store),
  }).catch(() => undefined);
}

function buildUsagePublicState(store) {
  return {
    accounts: store.accounts,
    lastAccountKey: store.lastAccountKey,
    autoRefreshMinutes: store.autoRefreshMinutes,
    refreshingAccounts: [...usageInFlight.keys()],
  };
}

function broadcastUsageState(store) {
  chrome.runtime.sendMessage({
    type: "gemini_usage_updated",
    state: buildUsagePublicState(store),
  }).catch(() => undefined);
}

async function recordUsageSnapshot(accountKey, extracted) {
  const store = await loadUsageStore();
  store.accounts[accountKey] = {
    accountKey,
    status: extracted.status,
    plan: extracted.plan || "",
    updatedText: extracted.updatedText || "",
    items: Array.isArray(extracted.items) ? extracted.items : [],
    url: extracted.url || buildGeminiUsageUrl(accountKey),
    error: extracted.error || null,
    fetchedAt: Date.now(),
  };
  store.lastAccountKey = accountKey;
  await saveUsageStore(store);
  return store;
}

async function scrapeTabOnce(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: "ISOLATED",
      func: extractGeminiUsageInPage,
    });
    return (results && results[0] && results[0].result) || null;
  } catch (error) {
    return { status: "error", error: String(error && error.message || error) };
  }
}

async function pollTabForUsage(tabId, timeoutMs = GEMINI_USAGE_POLL_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch (_) {
      return { status: "error", error: "tab_closed" };
    }
    if (tab && tab.url && tab.url.startsWith("https://accounts.google.com/")) {
      return { status: "signed_out", url: tab.url };
    }
    if (tab && tab.status === "complete") {
      last = await scrapeTabOnce(tabId);
      if (last && (last.status === "ok" || last.status === "signed_out")) return last;
    }
    await new Promise((resolve) => setTimeout(resolve, GEMINI_USAGE_POLL_INTERVAL_MS));
  }
  return last || { status: "timeout", error: "Timed out waiting for Gemini usage limits to render." };
}

async function findOpenUsageTab(accountKey) {
  const tabs = await chrome.tabs.query({ url: GEMINI_URL_PATTERN }).catch(() => []);
  return tabs.find((tab) => {
    if (internalUsageTabIds.has(tab.id)) return false;
    return isGeminiUsageUrl(tab.url || "") && parseGeminiAccountKey(tab.url || "") === accountKey;
  }) || null;
}

async function findPreferredGeminiAccountKey() {
  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  const activeKey = activeTab && activeTab.url ? parseGeminiAccountKey(activeTab.url) : null;
  if (activeKey) return activeKey;

  const tabs = await chrome.tabs.query({ url: GEMINI_URL_PATTERN }).catch(() => []);
  for (const tab of tabs) {
    if (internalUsageTabIds.has(tab.id)) continue;
    const key = parseGeminiAccountKey(tab.url || "");
    if (key) return key;
  }
  const store = await loadUsageStore();
  return store.lastAccountKey || "default";
}

async function refreshGeminiUsage(accountKey, { forceBackgroundTab = true } = {}) {
  const key = accountKey || (await findPreferredGeminiAccountKey());
  if (usageInFlight.has(key)) return usageInFlight.get(key);

  const task = (async () => {
    const beforeStore = await loadUsageStore();
    broadcastUsageState(beforeStore);

    // When not forcing a fresh fetch, read from an already-open usage tab first.
    if (!forceBackgroundTab) {
      const openTab = await findOpenUsageTab(key);
      if (openTab) {
        const result = await pollTabForUsage(openTab.id, 6000);
        if (result && result.status === "ok") {
          const store = await recordUsageSnapshot(key, result);
          return buildUsagePublicState(store);
        }
      }
    }

    // Open a short-lived background tab without touching any user tabs.
    const url = buildGeminiUsageUrl(key);
    let tempTab = null;
    creatingInternalUsageTab += 1;
    try {
      tempTab = await chrome.tabs.create({ url, active: false });
      internalUsageTabIds.add(tempTab.id);
    } finally {
      creatingInternalUsageTab = Math.max(0, creatingInternalUsageTab - 1);
    }

    try {
      const result = await pollTabForUsage(tempTab.id, GEMINI_USAGE_POLL_TIMEOUT_MS);
      const store = await recordUsageSnapshot(key, result);
      return buildUsagePublicState(store);
    } finally {
      if (tempTab && tempTab.id != null) {
        await chrome.tabs.remove(tempTab.id).catch(() => undefined);
        internalUsageTabIds.delete(tempTab.id);
      }
    }
  })();

  usageInFlight.set(key, task);
  try {
    return await task;
  } finally {
    usageInFlight.delete(key);
    const afterStore = await loadUsageStore();
    broadcastUsageState(afterStore);
  }
}

async function openGeminiUsageTab(accountKey) {
  const key = accountKey || (await findPreferredGeminiAccountKey());
  const existing = await findOpenUsageTab(key);
  if (existing && existing.id != null) {
    await chrome.tabs.update(existing.id, { active: true }).catch(() => undefined);
    if (existing.windowId != null) {
      await chrome.windows.update(existing.windowId, { focused: true }).catch(() => undefined);
    }
    return true;
  }
  await chrome.tabs.create({ url: buildGeminiUsageUrl(key), active: true });
  return true;
}

async function configureGeminiUsageAlarm(minutes) {
  const valid = GEMINI_USAGE_VALID_INTERVALS.includes(minutes) ? minutes : 0;
  const store = await loadUsageStore();
  store.autoRefreshMinutes = valid;
  await saveUsageStore(store);
  await chrome.alarms.clear(GEMINI_USAGE_ALARM).catch(() => undefined);
  if (valid > 0) {
    chrome.alarms.create(GEMINI_USAGE_ALARM, { periodInMinutes: valid });
  }
  return buildUsagePublicState(store);
}

function initGeminiUsageTracker() {
  if (typeof chrome === "undefined" || !chrome.tabs) return;

  // Restore periodic alarm if the owner previously enabled auto-refresh.
  loadUsageStore().then((store) => {
    if (store.autoRefreshMinutes > 0) {
      chrome.alarms.create(GEMINI_USAGE_ALARM, { periodInMinutes: store.autoRefreshMinutes });
    }
  }).catch(() => undefined);

  // Passive capture: whenever the user visits a Gemini usage tab, cache its data.
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (internalUsageTabIds.has(tabId)) return;
    if (changeInfo.status !== "complete") return;
    const url = (tab && tab.url) || changeInfo.url || "";
    if (!isGeminiUsageUrl(url)) return;
    const key = parseGeminiAccountKey(url);
    if (!key) return;
    pollTabForUsage(tabId, 7000).then((result) => {
      if (result && result.status === "ok") return recordUsageSnapshot(key, result);
      return undefined;
    }).catch(() => undefined);
  });

  // Optional periodic refresh (only runs if the owner enabled it and a Gemini tab is open).
  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (!alarm || alarm.name !== GEMINI_USAGE_ALARM) return;
    const store = await loadUsageStore();
    if (!store.autoRefreshMinutes) return;
    const geminiTabs = await chrome.tabs.query({ url: GEMINI_URL_PATTERN }).catch(() => []);
    const userGeminiTabs = geminiTabs.filter((tab) => !internalUsageTabIds.has(tab.id));
    if (userGeminiTabs.length === 0) return;
    const key = await findPreferredGeminiAccountKey();
    refreshGeminiUsage(key, { forceBackgroundTab: true }).catch(() => undefined);
  });
}

function handleGeminiUsageMessage(message, reply) {
  switch (message.type) {
    case "gemini_usage_get":
      loadUsageStore()
        .then((store) => reply({ ok: true, state: buildUsagePublicState(store) }))
        .catch((error) => reply({ ok: false, error: String(error) }));
      return true;
    case "gemini_usage_refresh":
      refreshGeminiUsage(message.accountKey || null, {
        forceBackgroundTab: message.forceBackgroundTab !== false,
      })
        .then((state) => reply({ ok: true, state }))
        .catch((error) => reply({ ok: false, error: String(error) }));
      return true;
    case "gemini_usage_set_auto_refresh":
      configureGeminiUsageAlarm(Number(message.minutes || 0))
        .then((state) => reply({ ok: true, state }))
        .catch((error) => reply({ ok: false, error: String(error) }));
      return true;
    case "gemini_usage_open":
      openGeminiUsageTab(message.accountKey || null)
        .then(() => reply({ ok: true }))
        .catch((error) => reply({ ok: false, error: String(error) }));
      return true;
    default:
      return false;
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    parseGeminiAccountKey,
    isGeminiUsageUrl,
    buildGeminiUsageUrl,
    parseGeminiUsageLines,
    extractGeminiUsageInPage,
  };
}
