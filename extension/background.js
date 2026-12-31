"use strict";

// Keeps a WebSocket open to the WebCoding Harness console on this machine, pairs
// this browser once the owner allows it, and runs the browser jobs the server
// sends (browser-use.js). The server writes to the socket every 20 s, which keeps this service
// worker from being stopped while it is idle; the alarm brings it back after
// the browser starts or the server restarts.

const DEFAULT_PORT = 8791;
const VERSION = chrome.runtime.getManifest().version;
const BROWSER = /Edg\//.test(navigator.userAgent) ? "msedge" : "chrome";

importScripts("browser-use.js");
importScripts("gemini-usage.js");
importScripts("gemini-auto-approve-bg.js");
importScripts("self-update.js");

let socket = null;
/** Jobs in progress, so the server can cancel them. */
const jobs = new Map();
/** What the side panel shows: disconnected, connecting, pairing, connected, refused or unpaired. */
let state = { status: "disconnected", code: null };
/**
 * After a lost connection, try again soon: a server restarted from the tray is
 * back within seconds. The worker is stopped about 30 s after the connection
 * ends, so later attempts are left to the alarm.
 */
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];
let retries = 0;
let retryTimer = null;

function retrySoon() {
  clearTimeout(retryTimer);
  if (retries >= RETRY_DELAYS_MS.length) return;
  retryTimer = setTimeout(connect, RETRY_DELAYS_MS[retries]);
  retries += 1;
}

function browserName() {
  const version = (navigator.userAgent.match(/(?:Edg|Chrome)\/(\d+)/) || [])[1] || "";
  const platform = /Windows/.test(navigator.userAgent) ? "Windows" : /Mac OS/.test(navigator.userAgent) ? "macOS" : "Linux";
  return `${BROWSER === "msedge" ? "Edge" : "Chrome"} ${version} on ${platform}`;
}

function setState(next) {
  state = { ...state, ...next };
  // Only the side panel listens; it is often closed.
  chrome.runtime.sendMessage({ type: "state", state }).catch(() => undefined);
}

async function connect() {
  if (socket && socket.readyState <= WebSocket.OPEN) return;
  const { port, token, paused } = await chrome.storage.local.get({ port: DEFAULT_PORT, token: null, paused: false });
  // After a refusal or a removed pairing, ask again only when the owner says so in the side panel.
  if (!token && paused) return;
  let ws;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${port}/api/browser/connect`);
  } catch (_) {
    return;
  }
  socket = ws;
  setState({ status: "connecting", code: null });
  ws.onopen = () => {
    const greeting = token
      ? { type: "hello", token, browser: BROWSER, version: VERSION }
      : { type: "pair", name: browserName(), browser: BROWSER, version: VERSION };
    ws.send(JSON.stringify(greeting));
  };
  ws.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch (_) {
      return;
    }
    handle(ws, message);
  };
  ws.onclose = () => {
    for (const job of jobs.values()) if (job.socket === ws) job.cancelled = true;
    if (socket === ws) for (const tabId of streams.keys()) dropView(tabId);
    if (socket === ws) socket = null;
    if (state.status === "refused" || state.status === "unpaired") return;
    setState({ status: "disconnected", code: null });
    retrySoon();
  };
  ws.onerror = () => undefined;
}

async function handle(ws, message) {
  switch (message.type) {
    case "ping":
      ws.send('{"type":"pong"}');
      return;
    case "welcome":
      retries = 0;
      rememberComputerName(message.computer);
      setState({ status: "connected", code: null });
      return;
    case "pair_pending":
      setState({ status: "pairing", code: message.code });
      return;
    case "paired":
      retries = 0;
      rememberComputerName(message.computer);
      await chrome.storage.local.set({ token: message.token, paused: false });
      setState({ status: "connected", code: null });
      return;
    case "pair_denied":
      await chrome.storage.local.set({ paused: true });
      setState({ status: "refused", code: null });
      return;
    case "unpaired":
      // The owner removed this browser's pairing.
      await chrome.storage.local.remove("token");
      await chrome.storage.local.set({ paused: true });
      setState({ status: "unpaired", code: null });
      return;
    case "job": {
      const job = { cancelled: false, dispatched: false, socket: ws };
      jobs.set(message.id, job);
      let response;
      try {
        response = await runBrowserJob(message.request || {}, job);
      } catch (error) {
        response = {
          ok: false,
          error: (error && error.code) || "BROWSER_EXTENSION_ERROR",
          message: String((error && error.message) || error).slice(0, 2000),
          input_dispatched: job.dispatched,
        };
        if (error && error.recovery) response.recovery = error.recovery;
        if (error && error.details) response.details = error.details;
      } finally {
        jobs.delete(message.id);
        lastBrowserJobAt = Date.now();
      }
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "result", id: message.id, response }));
      return;
    }
    case "cancel": {
      const job = jobs.get(message.id);
      if (job) job.cancelled = true;
      return;
    }
    default:
      return;
  }
}

// Clicking the toolbar button opens the side panel.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);

chrome.alarms.create("connect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name !== "connect") return;
  connect();
  reloadIfUpdated(() => jobs.size > 0 || usageInFlight.size > 0 || realClickInFlight.size > 0);
});
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.storage.onChanged.addListener((changes) => {
  if (!changes.port) return;
  if (socket) socket.close();
  socket = null;
  connect();
});
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (!message || sender.id !== chrome.runtime.id) return;
  if (typeof handleGeminiUsageMessage === "function" && handleGeminiUsageMessage(message, reply)) return true;
  if (typeof handleGeminiAutoApproveMessage === "function" && handleGeminiAutoApproveMessage(message, sender, reply)) return true;
  if (message.type === "get_state") {
    reply(state);
    return;
  }
  if (message.type === "pair_again") {
    chrome.storage.local.set({ paused: false }).then(() => {
      if (socket) socket.close();
      socket = null;
      connect();
    });
    reply(true);
  }
});
initGeminiUsageTracker();
initGeminiAutoApprove();
connect();
