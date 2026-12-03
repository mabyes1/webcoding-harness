"use strict";

// The side panel shows the server's own status page in a frame, and narrows it
// to the assistant in the active tab. It never touches the assistants' pages.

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
    }
  : {
      offline: "WebCoding Harness is not answering. When it runs on this computer, this panel shows what the assistants are doing. Retrying…",
      port: "Status page port",
      save: "Apply",
      pairing: (code) => `Pairing code ${code}: allow it on the status page below so the assistants can work in this browser.`,
      refused: "You refused to pair this browser, so the assistants cannot work in it.",
      unpaired: "This browser's pairing was removed, so the assistants cannot work in it.",
      pairAgain: "Pair again",
    };

const frame = document.getElementById("console");
const offline = document.getElementById("offline");
let port = DEFAULT_PORT;
let loaded = false;
let platform = "all";
let retry = null;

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
  if (!loaded) return;
  const next = await activePlatform();
  if (!next || next === platform) return;
  platform = next;
  frame.contentWindow.postMessage({ type: "webcoding-harness:filter", platform }, origin());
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
  if (sender.id === chrome.runtime.id && message && message.type === "state") showPairing(message.state);
});
chrome.runtime.sendMessage({ type: "get_state" }).then(showPairing, () => undefined);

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

chrome.storage.local.get({ port: DEFAULT_PORT }).then((stored) => {
  port = stored.port;
  document.getElementById("port").value = String(port);
  show();
});
