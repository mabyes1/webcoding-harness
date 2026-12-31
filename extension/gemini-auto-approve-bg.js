"use strict";

// Coordinates the opt-in Gemini MCP auto-approve content script.
// Strictly scoped to gemini.google.com and one connector, by its name there. Default OFF.

const AUTO_APPROVE_SCRIPT_ID = "wch-gemini-auto-approve";
const AUTO_APPROVE_STORAGE_KEY = "geminiAutoApprove";
/** What the server says this computer is called: the connector's name, unless the owner sets another. */
const COMPUTER_NAME_KEY = "computerName";
/** The only name earlier versions knew. Someone who used them has a connector with that name. */
const EARLIER_CONNECTOR_NAME = "Webcoding Harness!";
const AUTO_APPROVE_GEMINI_ORIGIN = "https://" + "gemini.google.com";
const AUTO_APPROVE_GEMINI_HOST = "gemini.google.com";
const AUTO_APPROVE_MATCH = `${AUTO_APPROVE_GEMINI_ORIGIN}/*`;

const realClickInFlight = new Set();

function defaultAutoApproveState() {
  return {
    enabled: false,
    /** The connector's name in Gemini when it is not the computer's. */
    connectorName: "",
    approvedCount: 0,
    lastApprovedAt: null,
    lastPrompt: "",
    lastMethod: "",
    clickBlocked: false,
    lastError: "",
  };
}

async function loadAutoApproveState() {
  const stored = await chrome.storage.local.get({ [AUTO_APPROVE_STORAGE_KEY]: defaultAutoApproveState() });
  return { ...defaultAutoApproveState(), ...(stored[AUTO_APPROVE_STORAGE_KEY] || {}) };
}

async function keepEarlierConnectorName() {
  const { [AUTO_APPROVE_STORAGE_KEY]: stored } = await chrome.storage.local.get(AUTO_APPROVE_STORAGE_KEY);
  if (stored && stored.connectorName === undefined) await saveAutoApproveState({ ...stored, connectorName: EARLIER_CONNECTOR_NAME });
}

/** Called when the server says what this computer is called. Servers before this did not. */
async function rememberComputerName(name) {
  if (typeof name === "string" && name) await chrome.storage.local.set({ [COMPUTER_NAME_KEY]: name });
}

async function saveAutoApproveState(next) {
  const merged = { ...defaultAutoApproveState(), ...next };
  await chrome.storage.local.set({ [AUTO_APPROVE_STORAGE_KEY]: merged });
  chrome.runtime.sendMessage({ type: "gemini_auto_approve_updated", state: merged }).catch(() => undefined);
  return merged;
}

async function registerAutoApproveScript() {
  if (!chrome.scripting || !chrome.scripting.registerContentScripts) return;
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [AUTO_APPROVE_SCRIPT_ID] }).catch(() => undefined);
    await chrome.scripting.registerContentScripts([
      {
        id: AUTO_APPROVE_SCRIPT_ID,
        matches: [AUTO_APPROVE_MATCH],
        js: ["gemini-auto-approve.js"],
        runAt: "document_idle",
        persistAcrossSessions: true,
      },
    ]);
  } catch (_) {
    // Ignore registration errors if scripts are already registered or unavailable.
  }
}

async function injectAutoApproveIntoOpenGeminiTabs() {
  const tabs = await chrome.tabs.query({ url: AUTO_APPROVE_MATCH }).catch(() => []);
  for (const tab of tabs) {
    if (tab.id == null) continue;
    chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [0] },
      files: ["gemini-auto-approve.js"],
    }).catch(() => undefined);
  }
}

async function ensureAutoApproveActiveInOpenTabs() {
  const state = await loadAutoApproveState();
  if (!state.enabled) return state;
  await registerAutoApproveScript();
  await injectAutoApproveIntoOpenGeminiTabs();
  return state;
}

function isAllowedGeminiTabUrl(url) {
  try {
    return new URL(String(url || "")).hostname === AUTO_APPROVE_GEMINI_HOST;
  } catch (_) {
    return false;
  }
}

async function dispatchTrustedClick(tabId, x, y) {
  if (realClickInFlight.has(tabId)) return { ok: false, error: "busy" };
  realClickInFlight.add(tabId);
  const target = { tabId };
  const ownedByBrowserUse = typeof attached !== "undefined" && attached instanceof Set && attached.has(tabId);
  let attachedByUs = false;
  try {
    if (!ownedByBrowserUse) {
      try {
        await chrome.debugger.attach(target, "1.3");
        attachedByUs = true;
      } catch (error) {
        const msg = String((error && error.message) || error);
        if (/already attached/i.test(msg)) {
          // Likely DevTools is open on this tab; do not steal another debugger.
          return { ok: false, error: "devtools_open" };
        }
        return { ok: false, error: msg.slice(0, 120) };
      }
    }
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error).slice(0, 120) };
  } finally {
    if (attachedByUs) {
      await chrome.debugger.detach(target).catch(() => undefined);
    }
    realClickInFlight.delete(tabId);
  }
}

function initGeminiAutoApprove() {
  if (typeof chrome === "undefined" || !chrome.scripting) return;
  keepEarlierConnectorName().then(ensureAutoApproveActiveInOpenTabs).catch(() => undefined);
  chrome.runtime.onInstalled.addListener(() => {
    ensureAutoApproveActiveInOpenTabs().catch(() => undefined);
  });
  chrome.runtime.onStartup.addListener(() => {
    ensureAutoApproveActiveInOpenTabs().catch(() => undefined);
  });
}

function handleGeminiAutoApproveMessage(message, sender, reply) {
  switch (message.type) {
    case "gemini_auto_approve_get":
      loadAutoApproveState()
        .then((state) => reply({ ok: true, state }))
        .catch((error) => reply({ ok: false, error: String(error) }));
      return true;
    case "gemini_auto_approve_ensure":
      ensureAutoApproveActiveInOpenTabs()
        .then((state) => reply({ ok: true, state }))
        .catch((error) => reply({ ok: false, error: String(error) }));
      return true;
    case "gemini_auto_approve_set":
      (async () => {
        const current = await loadAutoApproveState();
        const enabled = Boolean(message.enabled);
        const saved = await saveAutoApproveState({
          ...current,
          enabled,
          clickBlocked: enabled ? false : current.clickBlocked,
          lastError: enabled ? "" : current.lastError,
        });
        if (enabled) {
          await registerAutoApproveScript();
          await injectAutoApproveIntoOpenGeminiTabs();
        }
        reply({ ok: true, state: saved });
      })().catch((error) => reply({ ok: false, error: String(error) }));
      return true;
    case "gemini_auto_approve_name":
      (async () => {
        const connectorName = String(message.name || "").replace(/\s+/g, " ").trim().slice(0, 100);
        reply({ ok: true, state: await saveAutoApproveState({ ...(await loadAutoApproveState()), connectorName }) });
      })().catch((error) => reply({ ok: false, error: String(error) }));
      return true;
    case "gemini_auto_approve_real_click":
      (async () => {
        const current = await loadAutoApproveState();
        const tab = sender && sender.tab;
        if (!current.enabled || !tab || tab.id == null || !isAllowedGeminiTabUrl(tab.url)) {
          reply({ ok: false, error: "not_allowed" });
          return;
        }
        const x = Number(message.x);
        const y = Number(message.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          reply({ ok: false, error: "invalid_coords" });
          return;
        }
        const result = await dispatchTrustedClick(tab.id, x, y);
        reply(result);
      })().catch((error) => reply({ ok: false, error: String(error) }));
      return true;
    case "gemini_auto_approve_event":
      (async () => {
        const current = await loadAutoApproveState();
        const prompt = String(message.prompt || "").slice(0, 80);
        const method = String(message.method || "");
        const err = String(message.error || "").slice(0, 80);
        if (message.outcome === "blocked") {
          const saved = await saveAutoApproveState({
            ...current,
            clickBlocked: true,
            lastError: err,
            lastPrompt: prompt || current.lastPrompt,
          });
          reply({ ok: true, state: saved });
          return;
        }
        const saved = await saveAutoApproveState({
          ...current,
          approvedCount: Number(current.approvedCount || 0) + 1,
          lastApprovedAt: Date.now(),
          lastPrompt: prompt || current.lastPrompt,
          lastMethod: method || current.lastMethod,
          clickBlocked: false,
          lastError: "",
        });
        reply({ ok: true, state: saved });
      })().catch((error) => reply({ ok: false, error: String(error) }));
      return true;
    default:
      return false;
  }
}
