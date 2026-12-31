"use strict";

// The side panel shows the server's own status page in a frame, and narrows it
// to the assistant in the active tab, plus an optional Gemini usage limits card.

const DEFAULT_PORT = 8791;
const zh = /^zh/i.test(navigator.language || "");
const T = zh
  ? {
      offline: "連不到 WebCoding Harness。它在這台電腦上執行時，這裡會顯示 AI 正在做什麼。持續重試中…",
      port: "狀態頁連接埠",
      save: "套用",
      pairing: (code) => `配對代碼 ${code}：在下方狀態頁按「允許」後，AI 才能透過這個瀏覽器操作網頁。`,
      refused: "你拒絕了這個瀏覽器的配對，AI 不能透過它操作網頁。",
      unpaired: "這個瀏覽器的配對已經移除，AI 不能透過它操作網頁。",
      pairAgain: "重新配對",
      usageTitle: "Gemini",
      usageManual: "手動",
      usageAutoTip: "切換自動更新頻率（手動 / 5 分 / 15 分 / 30 分）",
      usageRefreshTip: "立即更新用量（會在背景短暫開啟用量頁後關閉）",
      usageOpenTip: "開啟 Gemini 用量限制頁面",
      usageLoading: "正在讀取 Gemini 用量…",
      usageEmpty: "尚未讀取此帳號用量",
      usageFetchNow: "立即讀取",
      usageSignedOut: "請先在瀏覽器登入 Google / Gemini 帳號",
      usageFailed: "讀取逾時或頁面未就緒，請重試或直接開啟用量頁",
      usageJustNow: "剛剛更新",
      usageMinsAgo: (m) => `${m} 分鐘前更新`,
      usageHoursAgo: (h) => `${h} 小時前更新`,
      usageRefreshing: "更新中…",
      usageLeft: (n) => `剩 ${n}%`,
      healthGood: "額度充裕",
      healthWarn: "額度偏高",
      healthBad: "接近上限",
      aaTitle: "自動允許",
      aaTargetTip: "只替這個名字的連接器按允許。改成你在 Gemini 取的名字；清空就用這台電腦的名字。",
      aaTargetEmpty: "連接器名稱",
      aaNoTarget: "填上 Gemini 裡的連接器名稱才會開始",
      aaOff: "已關閉 · 本機白名單照常把關",
      aaOnIdle: "監控中 · 僅自動點擊此 MCP 授權",
      aaOnLast: (prompt) => (prompt ? `監控中 · 上次：${prompt}` : "監控中 · 運作正常"),
      aaBlocked: "自動點擊未生效（請確認按鈕是否可見或重試）",
      aaBlockedDevtools: "真實點擊受阻：此分頁已開啟 DevTools，關閉後即可自動點擊",
      aaBtnOn: "開啟",
      aaBtnOff: "關閉",
    }
  : {
      offline: "WebCoding Harness is not answering. When it runs on this computer, this panel shows what the assistants are doing. Retrying…",
      port: "Status page port",
      save: "Apply",
      pairing: (code) => `Pairing code ${code}: allow it on the status page below so the assistants can work in this browser.`,
      refused: "You refused to pair this browser, so the assistants cannot work in it.",
      unpaired: "This browser's pairing was removed, so the assistants cannot work in it.",
      pairAgain: "Pair again",
      usageTitle: "Gemini",
      usageManual: "Manual",
      usageAutoTip: "Cycle auto-refresh interval (Manual / 5m / 15m / 30m)",
      usageRefreshTip: "Refresh usage now (briefly opens the usage page in a background tab)",
      usageOpenTip: "Open Gemini usage limits page",
      usageLoading: "Reading Gemini usage…",
      usageEmpty: "No usage snapshot yet for this account",
      usageFetchNow: "Fetch now",
      usageSignedOut: "Sign in to Google / Gemini in this browser first",
      usageFailed: "Could not read usage yet. Retry or open the usage page.",
      usageJustNow: "Updated just now",
      usageMinsAgo: (m) => `Updated ${m}m ago`,
      usageHoursAgo: (h) => `Updated ${h}h ago`,
      usageRefreshing: "Refreshing…",
      usageLeft: (n) => `${n}% left`,
      healthGood: "Healthy headroom",
      healthWarn: "Usage rising",
      healthBad: "Near limit",
      aaTitle: "Auto-approve",
      aaTargetTip: "Approves only for the connector with this name. Change it to the name you gave it in Gemini; empty means this computer's name.",
      aaTargetEmpty: "Connector name",
      aaNoTarget: "Enter the connector's name in Gemini to start",
      aaOff: "Off · local allowlist stays active",
      aaOnIdle: "Watching · locked to this MCP server",
      aaOnLast: (prompt) => (prompt ? `Watching · last: ${prompt}` : "Watching · active"),
      aaBlocked: "Auto-click did not dismiss the prompt",
      aaBlockedDevtools: "Trusted click blocked: close DevTools on the Gemini tab",
      aaBtnOn: "ON",
      aaBtnOff: "OFF",
    };

const frame = document.getElementById("console");
const offline = document.getElementById("offline");
let port = DEFAULT_PORT;
let loaded = false;
let platform = "all";
let retry = null;

const GEMINI_HOST = "gemini.google.com";
const GEMINI_URL_PATTERN = `https://${GEMINI_HOST}/*`;
const AUTO_INTERVALS = [0, 5, 15, 30];
let usageState = { accounts: {}, lastAccountKey: null, autoRefreshMinutes: 0, refreshingAccounts: [] };
let computerName = "";
let autoApproveState = { enabled: false, connectorName: "", approvedCount: 0, lastApprovedAt: null, lastPrompt: "", clickBlocked: false };
let usageCollapsed = false;
let activeGeminiAccount = null;
let hasOpenGeminiTab = false;
const autoFetchedAccounts = new Set();

/** Which assistant a page belongs to, or null for any other page. */
function platformOf(url) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch (_) {
    return null;
  }
  if (host === "chatgpt.com" || host.endsWith(".chatgpt.com") || host === "chat.openai.com") return "chatgpt";
  if (host === "gemini.google.com") return "gemini";
  if (host === "claude.ai" || host.endsWith(".claude.ai")) return "claude";
  return null;
}

function geminiAccountOf(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    return null;
  }
  if (parsed.hostname !== GEMINI_HOST) return null;
  const match = parsed.pathname.match(/^\/u\/(\d+)(?:\/|$)/);
  return match ? `u/${match[1]}` : "default";
}

async function activePlatform() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab && tab.url ? platformOf(tab.url) : null;
}

function origin() {
  return "http://127.0.0.1:" + port;
}

async function answering() {
  try {
    const response = await fetch(origin() + "/api/status", { cache: "no-store" });
    return response.ok;
  } catch (_) {
    return false;
  }
}

async function show() {
  clearTimeout(retry);
  if (await answering()) {
    platform = (await activePlatform()) || "all";
    frame.src = origin() + "/?platform=" + encodeURIComponent(platform);
    frame.hidden = false;
    offline.hidden = true;
    loaded = true;
    syncGeminiContext();
    return;
  }
  // Once loaded, the page itself says when the server stops answering and keeps trying.
  if (!loaded) {
    offline.hidden = false;
    retry = setTimeout(show, 3000);
  }
}

/** Follow the active tab: on ChatGPT show ChatGPT's calls, on Gemini Gemini's. Other pages change nothing. */
async function follow() {
  await syncGeminiContext();
  if (!loaded) return;
  const next = await activePlatform();
  if (!next || next === platform) return;
  platform = next;
  frame.contentWindow.postMessage({ type: "webcoding-harness:filter", platform }, origin());
  renderUsageCard();
}

function formatRelativeTime(timestamp) {
  if (!timestamp) return "";
  const diffMin = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
  if (diffMin < 1) return T.usageJustNow;
  if (diffMin < 60) return T.usageMinsAgo(diffMin);
  return T.usageHoursAgo(Math.floor(diffMin / 60));
}

function currentAccountKey() {
  return activeGeminiAccount || usageState.lastAccountKey || "default";
}

function shouldShowUsageCard() {
  if (platform === "chatgpt" || platform === "claude") return false;
  if (platform === "gemini") return true;
  return hasOpenGeminiTab || Object.keys(usageState.accounts || {}).length > 0;
}

function levelClass(percent) {
  if (percent >= 90) return "bad";
  if (percent >= 70) return "warn";
  return "";
}

const SVG_NS = "http://www.w3.org/2000/svg";
const GAUGE_R = 31;
const GAUGE_C = 2 * Math.PI * GAUGE_R;

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function makeClockIcon() {
  const s = svgEl("svg", { viewBox: "0 0 16 16", width: 10, height: 10, fill: "none", stroke: "currentColor", "stroke-width": 1.6, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" });
  s.append(svgEl("circle", { cx: 8, cy: 8, r: 6 }), svgEl("path", { d: "M8 4.8V8l2.2 1.4" }));
  return s;
}

function makeTileIcon(index) {
  const s = svgEl("svg", { class: "tile-ico", viewBox: "0 0 16 16", width: 12, height: 12, fill: "none", stroke: "currentColor", "stroke-width": 1.5, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" });
  if (index === 0) {
    s.append(svgEl("path", { d: "M8.8 1.8 3.6 9h4.1l-.5 5.2L12.4 7H8.3l.5-5.2Z" }));
  } else {
    s.append(svgEl("rect", { x: 2.3, y: 3.4, width: 11.4, height: 10.2, rx: 2 }), svgEl("path", { d: "M2.3 6.8h11.4M5.6 1.8v2.8M10.4 1.8v2.8" }));
  }
  return s;
}

function formatResetShort(raw) {
  return String(raw || "")
    .replace(/^重設時間[：:]\s*/, "")
    .replace(/^重置時間[：:]\s*/, "")
    .replace(/^Resets?\s+(?:at\s+)?/i, "")
    .replace(/(\d+月\d+日)(上午|下午)/, "$1 $2")
    .trim();
}

function createRingGauge(pct) {
  const wrap = document.createElement("div");
  wrap.className = "tile-gauge";

  const svg = svgEl("svg", { class: "gauge-svg", viewBox: "0 0 78 78", "aria-hidden": "true" });
  svg.append(
    svgEl("circle", { class: "gauge-ticks", cx: 39, cy: 39, r: 24.5 }),
    svgEl("circle", { class: "gauge-track", cx: 39, cy: 39, r: GAUGE_R }),
  );
  const visiblePct = pct > 0 ? Math.max(pct, 4) : 0;
  const arc = svgEl("circle", {
    class: "gauge-arc",
    cx: 39,
    cy: 39,
    r: GAUGE_R,
    "stroke-dasharray": GAUGE_C.toFixed(2),
    "stroke-dashoffset": (GAUGE_C * (1 - visiblePct / 100)).toFixed(2),
  });
  svg.append(arc);

  const center = document.createElement("div");
  center.className = "gauge-center";
  const numRow = document.createElement("div");
  numRow.className = "gauge-num-row";
  const num = document.createElement("span");
  num.className = "gauge-num";
  num.textContent = String(pct);
  const unit = document.createElement("span");
  unit.className = "gauge-unit";
  unit.textContent = "%";
  numRow.append(num, unit);

  const sub = document.createElement("div");
  sub.className = "gauge-sub";
  sub.textContent = T.usageLeft(Math.max(0, 100 - pct));
  center.append(numRow, sub);

  wrap.append(svg, center);
  return wrap;
}

function renderUsageCard() {
  const card = document.getElementById("gemini-panel");
  const showCard = shouldShowUsageCard();
  renderAutoApproveBar(showCard);
  card.hidden = !showCard;
  if (!showCard) return;

  const key = currentAccountKey();
  const snap = (usageState.accounts && usageState.accounts[key]) || null;
  const refreshing = Array.isArray(usageState.refreshingAccounts) && usageState.refreshingAccounts.includes(key);

  const toggle = document.getElementById("usage-toggle");
  const collapseBtn = document.getElementById("usage-collapse-btn");
  const planEl = document.getElementById("usage-plan");
  const acctEl = document.getElementById("usage-account");
  const miniEl = document.getElementById("usage-mini");
  const autoBtn = document.getElementById("usage-auto");
  const refreshBtn = document.getElementById("usage-refresh");
  const body = document.getElementById("usage-body");
  const list = document.getElementById("usage-list");
  const meta = document.getElementById("usage-meta");

  card.classList.toggle("is-refreshing", refreshing);
  toggle.setAttribute("aria-expanded", String(!usageCollapsed));
  collapseBtn.setAttribute("aria-expanded", String(!usageCollapsed));
  body.hidden = usageCollapsed;

  if (snap && snap.plan) {
    planEl.textContent = snap.plan;
    planEl.hidden = false;
  } else {
    planEl.hidden = true;
  }

  if (key && key !== "default") {
    acctEl.textContent = key;
    acctEl.hidden = false;
  } else {
    acctEl.hidden = true;
  }

  miniEl.textContent = "";
  if (usageCollapsed && snap && snap.status === "ok" && Array.isArray(snap.items) && snap.items.length > 0) {
    for (const item of snap.items.slice(0, 2)) {
      const pct = Math.max(0, Math.min(100, Number(item.percent) || 0));
      const cls = levelClass(pct);
      const chip = document.createElement("span");
      chip.className = `gp-mini-chip${cls ? ` ${cls}` : ""}`;
      const dot = document.createElement("span");
      dot.className = "gp-mini-dot";
      const name = document.createElement("span");
      name.className = "gp-mini-name";
      name.textContent = item.label || "";
      const val = document.createElement("span");
      val.className = "gp-mini-val";
      val.textContent = `${pct}%`;
      chip.append(dot, name, val);
      miniEl.append(chip);
    }
    miniEl.hidden = false;
  } else {
    miniEl.hidden = true;
  }

  const mins = Number(usageState.autoRefreshMinutes || 0);
  autoBtn.textContent = mins > 0 ? `${mins}m` : T.usageManual;
  autoBtn.classList.toggle("active", mins > 0);

  refreshBtn.disabled = refreshing;
  refreshBtn.classList.toggle("spinning", refreshing);

  list.textContent = "";
  meta.textContent = "";

  if (snap && snap.status === "ok" && Array.isArray(snap.items) && snap.items.length > 0) {
    const count = snap.items.length;
    list.dataset.count = String(count);
    let maxPct = 0;

    snap.items.forEach((item, idx) => {
      const pct = Math.max(0, Math.min(100, Number(item.percent) || 0));
      if (pct > maxPct) maxPct = pct;
      const cls = levelClass(pct);
      const isSingle = count === 1 || (count > 2 && count % 2 === 1 && idx === count - 1);

      const tile = document.createElement("div");
      tile.className = `usage-tile${cls ? ` ${cls}` : ""}${isSingle ? " span-full" : ""}`;

      const head = document.createElement("div");
      head.className = "tile-head";
      const label = document.createElement("span");
      label.className = "tile-label";
      label.textContent = item.label || "";
      label.title = item.label || "";
      head.append(label, makeTileIcon(idx));

      const gauge = createRingGauge(pct);
      gauge.title = item.percentText || `${pct}%`;

      let resetEl = null;
      if (item.resetText) {
        resetEl = document.createElement("div");
        resetEl.className = "tile-reset";
        resetEl.title = item.resetText;
        const resetText = document.createElement("span");
        resetText.className = "tile-reset-text";
        resetText.textContent = formatResetShort(item.resetText) || item.resetText;
        resetEl.append(makeClockIcon(), resetText);
      }

      if (isSingle) {
        const info = document.createElement("div");
        info.className = "tile-info";
        info.append(head);
        if (resetEl) info.append(resetEl);
        tile.append(info, gauge);
      } else {
        tile.append(head, gauge);
        if (resetEl) tile.append(resetEl);
      }

      list.append(tile);
    });

    const left = document.createElement("span");
    left.className = "meta-left";
    const pulse = document.createElement("span");
    pulse.className = "meta-pulse";
    const timeText = document.createElement("span");
    timeText.textContent = formatRelativeTime(snap.fetchedAt) || snap.updatedText || "";
    left.append(pulse, timeText);

    const right = document.createElement("span");
    const healthCls = maxPct >= 90 ? "bad" : maxPct >= 70 ? "warn" : "good";
    right.className = `meta-health ${refreshing ? "" : healthCls}`;
    right.textContent = refreshing ? T.usageRefreshing : (maxPct >= 90 ? T.healthBad : maxPct >= 70 ? T.healthWarn : T.healthGood);
    meta.append(left, right);
    return;
  }

  list.dataset.count = "0";
  const empty = document.createElement("div");
  empty.className = "usage-empty";
  const msg = document.createElement("span");
  if (refreshing) msg.textContent = T.usageLoading;
  else if (snap && snap.status === "signed_out") msg.textContent = T.usageSignedOut;
  else if (snap && snap.status && snap.status !== "ok") msg.textContent = T.usageFailed;
  else msg.textContent = T.usageEmpty;
  empty.append(msg);

  if (!refreshing) {
    const fetchBtn = document.createElement("button");
    fetchBtn.type = "button";
    fetchBtn.className = "usage-fetch-btn";
    fetchBtn.textContent = T.usageFetchNow;
    fetchBtn.addEventListener("click", () => requestUsageRefresh(true));
    empty.append(fetchBtn);
  }
  list.append(empty);
}

function renderAutoApproveBar(show) {
  const strip = document.getElementById("auto-approve-bar");
  const badgeEl = document.getElementById("aa-badge");
  const countEl = document.getElementById("aa-count");
  const statusEl = document.getElementById("aa-status");
  const toggleBtn = document.getElementById("aa-toggle");
  if (!show) return;

  const on = Boolean(autoApproveState.enabled);
  const blocked = Boolean(on && autoApproveState.clickBlocked);
  const count = Number(autoApproveState.approvedCount || 0);
  const stateLabel = on ? T.aaBtnOn : T.aaBtnOff;
  const target = autoApproveState.connectorName || computerName;
  const targetEl = document.getElementById("aa-target");
  if (document.activeElement !== targetEl) targetEl.value = target;

  toggleBtn.classList.toggle("active", on);
  toggleBtn.setAttribute("aria-checked", String(on));
  toggleBtn.setAttribute("aria-label", `${T.aaTitle}: ${stateLabel}`);
  toggleBtn.title = `${T.aaTitle} (${stateLabel})`;

  strip.classList.toggle("on", on && !blocked);
  strip.classList.toggle("warn", blocked);
  badgeEl.classList.toggle("on", on && !blocked);
  badgeEl.classList.toggle("warn", blocked);

  if (on && count > 0) {
    countEl.textContent = `×${count}`;
    countEl.hidden = false;
  } else {
    countEl.hidden = true;
  }

  statusEl.classList.toggle("warn", blocked);
  if (!on) {
    statusEl.textContent = T.aaOff;
  } else if (!target) {
    statusEl.textContent = T.aaNoTarget;
  } else if (blocked) {
    statusEl.textContent = autoApproveState.lastError === "devtools_open" ? T.aaBlockedDevtools : T.aaBlocked;
  } else {
    statusEl.textContent = count > 0 ? T.aaOnLast(autoApproveState.lastPrompt) : T.aaOnIdle;
  }
  statusEl.title = statusEl.textContent;
}

async function requestUsageRefresh(forceBackgroundTab) {
  const accountKey = currentAccountKey();
  const response = await chrome.runtime.sendMessage({
    type: "gemini_usage_refresh",
    accountKey,
    forceBackgroundTab,
  }).catch(() => null);
  if (response && response.ok && response.state) {
    usageState = response.state;
    renderUsageCard();
  }
}

async function syncGeminiContext() {
  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  const activeAcct = activeTab && activeTab.url ? geminiAccountOf(activeTab.url) : null;
  const geminiTabs = await chrome.tabs.query({ url: GEMINI_URL_PATTERN }).catch(() => []);
  hasOpenGeminiTab = geminiTabs.length > 0;
  if (activeAcct) {
    activeGeminiAccount = activeAcct;
  } else if (!activeGeminiAccount && geminiTabs.length > 0) {
    activeGeminiAccount = geminiAccountOf(geminiTabs[0].url || "");
  }
  renderUsageCard();

  if (hasOpenGeminiTab && autoApproveState.enabled) {
    chrome.runtime.sendMessage({ type: "gemini_auto_approve_ensure" }).catch(() => undefined);
  }

  const key = currentAccountKey();
  const hasSnap = Boolean(usageState.accounts && usageState.accounts[key] && usageState.accounts[key].status === "ok");
  if (shouldShowUsageCard() && !hasSnap && !autoFetchedAccounts.has(key)) {
    autoFetchedAccounts.add(key);
    requestUsageRefresh(false);
  }
}

/** The background keeps the connection; the panel only shows where pairing stands. */
function showPairing(state) {
  const bar = document.getElementById("pairing");
  const button = document.getElementById("pairing-button");
  const text = document.getElementById("pairing-text");
  if (!state) return;
  if (state.status === "pairing") {
    text.textContent = T.pairing(state.code);
    button.hidden = true;
    bar.hidden = false;
  } else if (state.status === "refused" || state.status === "unpaired") {
    text.textContent = state.status === "refused" ? T.refused : T.unpaired;
    button.hidden = false;
    bar.hidden = false;
  } else {
    bar.hidden = true;
  }
}

document.getElementById("pairing-button").textContent = T.pairAgain;
document.getElementById("pairing-button").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "pair_again" }).catch(() => undefined);
});
chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id !== chrome.runtime.id || !message) return;
  if (message.type === "state") showPairing(message.state);
  if (message.type === "gemini_usage_updated" && message.state) {
    usageState = message.state;
    renderUsageCard();
  }
  if (message.type === "gemini_auto_approve_updated" && message.state) {
    autoApproveState = message.state;
    renderAutoApproveBar(shouldShowUsageCard());
  }
});
chrome.runtime.sendMessage({ type: "get_state" }).then(showPairing, () => undefined);

document.getElementById("usage-title").textContent = T.usageTitle;
document.getElementById("aa-title").textContent = T.aaTitle;
const aaTargetEl = document.getElementById("aa-target");
aaTargetEl.title = T.aaTargetTip;
aaTargetEl.placeholder = T.aaTargetEmpty;
aaTargetEl.setAttribute("aria-label", T.aaTargetEmpty);
aaTargetEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter") aaTargetEl.blur();
});
aaTargetEl.addEventListener("change", async () => {
  const name = aaTargetEl.value.trim();
  const response = await chrome.runtime.sendMessage({
    type: "gemini_auto_approve_name",
    // The computer's own name is not stored, so that it follows when the computer is renamed.
    name: name === computerName ? "" : name,
  }).catch(() => null);
  if (response && response.ok && response.state) autoApproveState = response.state;
  aaTargetEl.blur();
  renderAutoApproveBar(shouldShowUsageCard());
});
document.getElementById("aa-toggle").addEventListener("click", async () => {
  const next = !autoApproveState.enabled;
  const response = await chrome.runtime.sendMessage({
    type: "gemini_auto_approve_set",
    enabled: next,
  }).catch(() => null);
  if (response && response.ok && response.state) {
    autoApproveState = response.state;
    renderAutoApproveBar(shouldShowUsageCard());
  }
});
document.getElementById("usage-auto").title = T.usageAutoTip;
document.getElementById("usage-refresh").title = T.usageRefreshTip;
document.getElementById("usage-open").title = T.usageOpenTip;
function toggleUsageCollapse() {
  usageCollapsed = !usageCollapsed;
  chrome.storage.local.set({ geminiUsageCollapsed: usageCollapsed }).catch(() => undefined);
  renderUsageCard();
}
document.getElementById("usage-toggle").addEventListener("click", toggleUsageCollapse);
document.getElementById("usage-collapse-btn").addEventListener("click", toggleUsageCollapse);

// Subtle cursor-following specular spotlight across the glass card.
const geminiPanelEl = document.getElementById("gemini-panel");
geminiPanelEl.addEventListener("pointermove", (event) => {
  const rect = geminiPanelEl.getBoundingClientRect();
  geminiPanelEl.style.setProperty("--mx", `${event.clientX - rect.left}px`);
  geminiPanelEl.style.setProperty("--my", `${event.clientY - rect.top}px`);
  geminiPanelEl.style.setProperty("--spot-alpha", "1");
});
geminiPanelEl.addEventListener("pointerleave", () => {
  geminiPanelEl.style.setProperty("--spot-alpha", "0");
});
document.getElementById("usage-refresh").addEventListener("click", () => requestUsageRefresh(true));
document.getElementById("usage-open").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "gemini_usage_open", accountKey: currentAccountKey() }).catch(() => undefined);
});
document.getElementById("usage-auto").addEventListener("click", async () => {
  const current = Number(usageState.autoRefreshMinutes || 0);
  const idx = AUTO_INTERVALS.indexOf(current);
  const next = AUTO_INTERVALS[(idx + 1) % AUTO_INTERVALS.length];
  const response = await chrome.runtime.sendMessage({
    type: "gemini_usage_set_auto_refresh",
    minutes: next,
  }).catch(() => null);
  if (response && response.ok && response.state) {
    usageState = response.state;
    renderUsageCard();
  }
});

document.getElementById("offline-text").textContent = T.offline;
document.getElementById("port-label").textContent = T.port;
document.getElementById("port-save").textContent = T.save;
document.getElementById("port-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const value = Number(document.getElementById("port").value);
  if (!Number.isInteger(value) || value < 1 || value > 65535) return;
  port = value;
  await chrome.storage.local.set({ port });
  loaded = false;
  show();
});

/** The theme is chosen on the status page; the panel around it follows, and remembers it for next time. */
function applyTheme(theme) {
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
}
window.addEventListener("message", (event) => {
  if (event.source !== frame.contentWindow || event.origin !== origin()) return;
  const data = event.data;
  if (!data || data.type !== "webcoding-harness:theme") return;
  applyTheme(data.theme);
  chrome.storage.local.set({ theme: data.theme }).catch(() => undefined);
});
chrome.storage.local.get({ theme: "auto" }).then((stored) => applyTheme(stored.theme), () => undefined);

chrome.tabs.onActivated.addListener(follow);
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url) follow();
});
chrome.windows.onFocusChanged.addListener(follow);

chrome.storage.local.get({ port: DEFAULT_PORT, geminiUsageCollapsed: false }).then(async (stored) => {
  port = stored.port;
  usageCollapsed = Boolean(stored.geminiUsageCollapsed);
  document.getElementById("port").value = String(port);
  const usageResp = await chrome.runtime.sendMessage({ type: "gemini_usage_get" }).catch(() => null);
  if (usageResp && usageResp.ok && usageResp.state) usageState = usageResp.state;
  ({ computerName } = await chrome.storage.local.get({ computerName: "" }));
  const aaResp = await chrome.runtime.sendMessage({ type: "gemini_auto_approve_get" }).catch(() => null);
  if (aaResp && aaResp.ok && aaResp.state) autoApproveState = aaResp.state;
  await syncGeminiContext();
  show();
});

setInterval(() => {
  if (shouldShowUsageCard()) renderUsageCard();
}, 30_000);
