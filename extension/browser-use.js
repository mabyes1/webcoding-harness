"use strict";

// The browser jobs the WebCoding Harness server sends (the browser_use tool).
// Each assistant works in its own tabs: the ones it opened, kept in a tab
// group, and the user's tabs it was allowed to claim. Pages are read by
// page-agent.js; clicks and keys go through the debugger protocol, so pages
// receive them as real input.

const MAX_OWN_TABS = 20;
/** A claim left untouched this long can be taken over by another assistant. */
const TAKEOVER_AFTER_MS = 30 * 60 * 1000;
/** The debugger (and the browser's "is debugging" bar) is detached after this long without use. */
const DEBUGGER_IDLE_MS = 2 * 60 * 1000;
const COMMAND_TIMEOUT_MS = 10_000;
/** How long a background tab gets to draw for a screenshot before it is shown for a moment. */
const BACKGROUND_SHOT_MS = 3000;
const FRONT_SHOT_MS = 8000;
/** The longest a click waits for its mouse move to be answered before pressing. */
const MOVE_ANSWER_MS = 3000;
// Once attached and drawn, a background tab can take a second to acknowledge
// a move. The following press carries its own coordinates and stays in order.
const WARM_MOVE_MS = 35;
/** The longest a freshly attached tab is given to draw its first frame. */
const FIRST_FRAME_MS = 2000;
const LOAD_TIMEOUT_MS = 30_000;
const SHOT_MAX_WIDTH = 1280;
const DEFAULT_WAIT_MS = 5000;

const BROWSER_ACTIONS = [
  "capabilities", "list_tabs", "open_tab", "select_tab", "claim_tab", "release_tab", "close_tab", "show_tab",
  "inspect", "screenshot", "navigate", "back", "forward", "reload",
  "click", "hover", "type_text", "press_key", "scroll", "select_option", "drag", "wait_for", "sequence",
];
const INPUT_ACTIONS = new Set(["click", "hover", "type_text", "press_key", "scroll", "select_option", "drag"]);

class JobError extends Error {
  constructor(code, message, recovery, details) {
    super(message);
    this.code = code;
    this.recovery = recovery;
    this.details = details;
  }
}

function fail(code, message, recovery, details) {
  throw new JobError(code, message, recovery, details);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function clip(text, max) {
  const value = String(text ?? "");
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

// ---------- who owns which tab ----------

/**
 * owners: key → { label, current, groupId }
 * tabs: tab id → { owner, kind: "opened" | "claimed", used }
 * scales: tab id → page pixels per screenshot pixel, from the latest screenshot
 * stopped: tab id → owner key, for tabs the user took back with the debugging bar's Cancel
 */
let registry = { owners: {}, tabs: {}, scales: {}, stopped: {} };
const registryReady = chrome.storage.session
  .get("browserState")
  .then((stored) => {
    if (stored.browserState) registry = { owners: {}, tabs: {}, scales: {}, stopped: {}, ...stored.browserState };
  })
  .catch(() => undefined);

function save() {
  return chrome.storage.session.set({ browserState: registry }).catch(() => undefined);
}

function ownerRecord(owner) {
  const record = registry.owners[owner.key] || { label: owner.label, current: null, groupId: null };
  record.label = owner.label;
  registry.owners[owner.key] = record;
  return record;
}

function dropView(tabId) {
  views.delete(tabId);
  const stream = streams.get(tabId);
  if (!stream) return;
  stream.wake?.();
  streams.delete(tabId);
  // Do not inject a new agent into a released or newly navigated page.
  chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] }, world: "ISOLATED", func: agentCall, args: ["stopWatching", {}],
  }).catch(() => undefined);
}

function forgetTab(tabId) {
  dropView(tabId);
  delete registry.tabs[tabId];
  delete registry.scales[tabId];
  delete registry.stopped[tabId];
  for (const record of Object.values(registry.owners)) if (record.current === tabId) record.current = null;
}

chrome.tabs.onRemoved.addListener((tabId) => {
  registryReady.then(() => {
    if (!registry.tabs[tabId] && !registry.stopped[tabId]) return;
    forgetTab(tabId);
    save();
  });
});

/**
 * Tabs a page opens while an assistant's input is landing belong to that
 * assistant, and stay in the background. Chrome's openerTabId names the tab in
 * front rather than the background tab that was clicked, so the new tab is
 * matched by window and time instead.
 * tab id → { windowId, front: the tab that was in front, opened: [tab ids] }
 */
const busyTabs = new Map();
const NEW_TAB_PAGE = /^(chrome|edge):\/\/newtab/;
chrome.tabs.onCreated.addListener((tab) => {
  if (NEW_TAB_PAGE.test(tab.pendingUrl || tab.url || "")) return; // The user pressed Ctrl+T.
  if (typeof isInternalGeminiUsageTab === "function" && isInternalGeminiUsageTab(tab)) return;
  const candidates = [...busyTabs.entries()].filter(([, busy]) => busy.windowId === tab.windowId);
  if (candidates.length !== 1) return;
  const [busyId, busy] = candidates[0];
  const entry = registry.tabs[busyId];
  if (!entry) return;
  registry.tabs[tab.id] = { owner: entry.owner, kind: "opened", used: Date.now() };
  busy.opened.push(tab.id);
  save();
  if (tab.active && busy.front != null && busy.front !== tab.id) chrome.tabs.update(busy.front, { active: true }).catch(() => undefined);
  const record = registry.owners[entry.owner];
  if (record) addToGroup({ key: entry.owner, label: record.label }, tab);
});

/** Run input on a tab, watching for the tabs it opens. */
async function watchingNewTabs(tab, opened, work) {
  const [front] = await chrome.tabs.query({ active: true, windowId: tab.windowId }).catch(() => []);
  busyTabs.set(tab.id, { windowId: tab.windowId, front: front?.id ?? null, opened });
  try {
    return await work();
  } finally {
    busyTabs.delete(tab.id);
  }
}

function tabRow(tab, owner) {
  const entry = registry.tabs[tab.id];
  const row = {
    tab_id: tab.id,
    title: clip(tab.title, 120),
    url: clip(tab.url || tab.pendingUrl || "", 300),
    yours: entry && entry.owner === owner.key ? entry.kind : null,
  };
  if (entry && entry.owner !== owner.key) row.in_use_by_other = true;
  if (tab.active) row.active = true;
  if (registry.owners[owner.key]?.current === tab.id) row.current = true;
  return row;
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch (_) {
    return null;
  }
}

function checkStopped(owner, tabId) {
  if (registry.stopped[tabId] !== owner.key) return;
  delete registry.stopped[tabId];
  save();
  fail(
    "USER_STOPPED",
    `The user stopped your control of tab ${tabId} (Cancel on the browser's debugging bar).`,
    "Ask the user whether to continue before you claim it again.",
  );
}

/** The tab a page action works on: the one named, or the one this assistant used last. */
async function workingTab(owner, requestedId) {
  const record = ownerRecord(owner);
  const tabId = requestedId ?? record.current;
  if (tabId == null) {
    fail("NO_TAB", "You have no tab yet.", "open_tab starts one; claim_tab takes a tab the user asked you to use (list_tabs shows them).");
  }
  checkStopped(owner, tabId);
  const tab = await getTab(tabId);
  if (!tab) {
    forgetTab(tabId);
    save();
    fail("TAB_NOT_FOUND", `Tab ${tabId} is closed.`, "list_tabs shows the open tabs.");
  }
  const entry = registry.tabs[tabId];
  if (!entry || entry.owner !== owner.key) {
    fail(
      "TAB_NOT_YOURS",
      `Tab ${tabId} is not one of yours.`,
      entry ? "Another assistant is using it." : "claim_tab it first, but only if the user asked you to work in it.",
    );
  }
  entry.used = Date.now();
  record.current = tabId;
  save();
  return tab;
}

async function addToGroup(owner, tab) {
  const record = ownerRecord(owner);
  try {
    if (record.groupId != null) {
      const group = await chrome.tabGroups.get(record.groupId).catch(() => null);
      if (group && group.windowId === tab.windowId) {
        await chrome.tabs.group({ groupId: group.id, tabIds: [tab.id] });
        return;
      }
    }
    const groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
    await chrome.tabGroups.update(groupId, { title: `WebCoding · ${owner.label}`, color: "cyan", collapsed: false });
    record.groupId = groupId;
    save();
  } catch (_) {
    // Groups only help the user see which tabs are the assistant's.
  }
}

// ---------- one tab at a time ----------

const tabLocks = new Map();

async function withTabLock(tabId, work) {
  const previous = tabLocks.get(tabId) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => (release = resolve));
  const chained = previous.then(() => current);
  tabLocks.set(tabId, chained);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (tabLocks.get(tabId) === chained) tabLocks.delete(tabId);
  }
}

// ---------- the page script ----------

function agentCall(operation, args, expectedDocument) {
  return globalThis.__webcodingAgent ? globalThis.__webcodingAgent.run(operation, args, expectedDocument) : { missing: true };
}

async function page(tabId, operation, args = {}, expectedDocument = null) {
  const target = { tabId, frameIds: [0] };
  const call = () => chrome.scripting.executeScript({ target, world: "ISOLATED", func: agentCall, args: [operation, args, expectedDocument] });
  let results;
  try {
    results = await call();
    if (results?.[0]?.result?.missing) {
      await chrome.scripting.executeScript({ target, world: "ISOLATED", files: ["page-agent.js"] });
      results = await call();
    }
  } catch (error) {
    throw scriptingError(error, tabId);
  }
  const answer = results?.[0]?.result;
  if (!answer || answer.missing) fail("PAGE_BUSY", "The page did not answer; it may still be loading.", "Try again in a moment.");
  if (!answer.ok) throw new JobError(answer.error, answer.message, answer.recovery, answer.details);
  return answer.value;
}

function scriptingError(error, tabId) {
  const message = String((error && error.message) || error);
  if (/No tab with id/i.test(message)) return new JobError("TAB_NOT_FOUND", `Tab ${tabId} is closed.`, "list_tabs shows the open tabs.");
  if (/error page/i.test(message)) {
    return new JobError("PAGE_LOAD_FAILED", "The tab shows the browser's error page: the site did not load.", "Check the address, or reload.");
  }
  if (/Cannot access|cannot be scripted|chrome:\/\/|edge:\/\/|extensions gallery|Missing host permission/i.test(message)) {
    return new JobError(
      "PAGE_NOT_SCRIPTABLE",
      "The browser does not let extensions read this page (browser settings, the extension store, or another protected page).",
      "Navigate to a normal web page.",
    );
  }
  return new JobError("PAGE_ERROR", clip(message, 500), "Try again; if it keeps failing, reload the page.");
}

// ---------- the debugger protocol ----------

const attached = new Set();
const attaching = new Map();
const debuggerUse = new Map();

/*
 * One attach per tab at a time. A click sends its move without waiting, so the
 * move and the press can both find the tab unattached; a second attach would
 * see "already attached", detach, and fail the first one's command mid-click.
 */
function ensureAttached(tabId) {
  if (attached.has(tabId)) return Promise.resolve();
  let pending = attaching.get(tabId);
  if (!pending) {
    pending = attach(tabId).finally(() => attaching.delete(tabId));
    attaching.set(tabId, pending);
  }
  return pending;
}

async function attach(tabId) {
  const target = { tabId };
  try {
    await chrome.debugger.attach(target, "1.3");
  } catch (error) {
    const message = String((error && error.message) || error);
    if (!/already attached/i.test(message)) fail("DEBUGGER_FAILED", clip(message, 300), "Reload the tab and try again.");
    // After the worker restarts, the session may still be ours.
    try {
      await chrome.debugger.detach(target);
      await chrome.debugger.attach(target, "1.3");
    } catch (_) {
      fail("DEBUGGER_BUSY", "Another debugger (DevTools?) is attached to this tab.", "Ask the user to close DevTools on that tab.");
    }
  }
  // Background tabs then behave as if focused: focus events and :focus work.
  await chrome.debugger.sendCommand(target, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined);
  // A tab opened in the background has never been drawn. Attaching makes it
  // visible, and until its first frame the browser drops presses and keys
  // (moves get through), so a click can vanish. Wait for two frames.
  await Promise.race([
    chrome.debugger.sendCommand(target, "Runtime.evaluate", {
      expression: "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))",
      awaitPromise: true,
    }).catch(() => undefined),
    sleep(FIRST_FRAME_MS),
  ]);
  attached.add(tabId);
}

async function cdp(tabId, method, params = {}, timeoutMs = COMMAND_TIMEOUT_MS) {
  await ensureAttached(tabId);
  debuggerUse.set(tabId, Date.now());
  let timer;
  try {
    return await Promise.race([
      chrome.debugger.sendCommand({ tabId }, method, params),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new JobError("BROWSER_COMMAND_TIMEOUT", `The browser did not finish ${method} in time.`, "Read the page before repeating anything.")),
          timeoutMs,
        );
      }),
    ]);
  } catch (error) {
    if (error instanceof JobError) throw error;
    const message = String((error && error.message) || error);
    if (/not attached|Detached/i.test(message)) attached.delete(tabId);
    throw new JobError("BROWSER_COMMAND_FAILED", `${method}: ${clip(message, 300)}`, "Read the page before repeating anything.");
  } finally {
    clearTimeout(timer);
  }
}

async function detach(tabId) {
  debuggerUse.delete(tabId);
  if (!attached.delete(tabId)) return;
  await chrome.debugger.detach({ tabId }).catch(() => undefined);
}

setInterval(() => {
  for (const [tabId, used] of debuggerUse) if (Date.now() - used > DEBUGGER_IDLE_MS) detach(tabId);
}, 30_000);

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId;
  attached.delete(tabId);
  debuggerUse.delete(tabId);
  if (reason !== "canceled_by_user") return;
  // The user pressed Cancel on the "is debugging this browser" bar: give the tab back to them.
  registryReady.then(() => {
    const entry = registry.tabs[tabId];
    if (!entry) return;
    forgetTab(tabId);
    registry.stopped[tabId] = entry.owner;
    save();
  });
});

// ---------- input ----------

const BUTTON_BITS = { left: 1, right: 2, middle: 4 };

/*
 * A background tab draws about once a second, and the browser answers a mouse
 * move only after the next frame. The move on initial attachment is waited
 * for (a press sent before it is answered can be lost); the moves of a drag are
 * then sent without waiting for each answer, and still arrive in order.
 */

async function click(tabId, point, button, count, job, owner, expectedDocument) {
  const { x, y } = point;
  const before = (await getTab(tabId))?.url;
  // Right after the debugger attaches, a press sent before the move is answered
  // is lost: links do not open. The answer waits for the tab's next frame, so a
  // tab hidden for long gets a deadline rather than an error.
  const moveTimeout = attached.has(tabId) ? WARM_MOVE_MS : MOVE_ANSWER_MS;
  const moved = cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y }).catch(() => undefined);
  await Promise.race([moved, sleep(moveTimeout)]);
  if (expectedDocument) await page(tabId, "watch", {}, expectedDocument);
  for (let i = 1; i <= count; i++) {
    if (job.cancelled) cancelled();
    if (registry.tabs[tabId]?.owner !== owner.key) fail("TAB_NOT_YOURS", "The tab was released.");
    job.dispatched = true;
    await cdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons: BUTTON_BITS[button], clickCount: i });
    try {
      await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount: i });
    } catch (error) {
      // A click that starts a navigation can lose the debugger before the release is answered.
      if (!(await navigatedAway(tabId, before))) throw error;
      return;
    }
  }
}

async function navigatedAway(tabId, before) {
  const tab = await getTab(tabId);
  return !!tab && (tab.status === "loading" || !!tab.pendingUrl || tab.url !== before);
}

async function drag(tabId, from, to, job) {
  let dropData = null;
  const onEvent = (source, method, params) => {
    if (source.tabId === tabId && method === "Input.dragIntercepted") dropData = params.data;
  };
  chrome.debugger.onEvent.addListener(onEvent);
  // HTML drag and drop only works through intercepted drags; pointer-based dragging works either way.
  await cdp(tabId, "Input.setInterceptDrags", { enabled: true }).catch(() => undefined);
  let last = from;
  try {
    const start = cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x, y: from.y }).catch(() => undefined);
    await Promise.race([start, sleep(MOVE_ANSWER_MS)]);
    const moves = [];
    await cdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1 });
    job.dispatched = true;
    const steps = 12;
    for (let i = 1; i <= steps; i++) {
      if (job.cancelled) break;
      last = { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps };
      moves.push(cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: last.x, y: last.y, button: "left", buttons: 1 }));
      await sleep(16);
    }
    await Promise.all(moves);
    await sleep(50);
    if (dropData && !job.cancelled) {
      for (const type of ["dragEnter", "dragOver", "drop"]) {
        await cdp(tabId, "Input.dispatchDragEvent", { type, x: to.x, y: to.y, data: dropData });
      }
    }
  } finally {
    await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: last.x, y: last.y, button: "left", buttons: 0, clickCount: 1 }).catch(() => undefined);
    chrome.debugger.onEvent.removeListener(onEvent);
    await cdp(tabId, "Input.setInterceptDrags", { enabled: false }).catch(() => undefined);
  }
  if (job.cancelled) cancelled();
}

const MODIFIERS = {
  alt: { bit: 1, key: "Alt", code: "AltLeft", keyCode: 18 },
  control: { bit: 2, key: "Control", code: "ControlLeft", keyCode: 17 },
  meta: { bit: 4, key: "Meta", code: "MetaLeft", keyCode: 91 },
  shift: { bit: 8, key: "Shift", code: "ShiftLeft", keyCode: 16 },
};
const MODIFIER_NAMES = { alt: "alt", option: "alt", ctrl: "control", control: "control", cmd: "meta", command: "meta", meta: "meta", win: "meta", shift: "shift" };
const NAMED_KEYS = {
  enter: ["Enter", "Enter", 13, "\r"], return: ["Enter", "Enter", 13, "\r"], tab: ["Tab", "Tab", 9],
  escape: ["Escape", "Escape", 27], esc: ["Escape", "Escape", 27], backspace: ["Backspace", "Backspace", 8],
  delete: ["Delete", "Delete", 46], del: ["Delete", "Delete", 46], insert: ["Insert", "Insert", 45],
  space: [" ", "Space", 32, " "], arrowup: ["ArrowUp", "ArrowUp", 38], up: ["ArrowUp", "ArrowUp", 38],
  arrowdown: ["ArrowDown", "ArrowDown", 40], down: ["ArrowDown", "ArrowDown", 40],
  arrowleft: ["ArrowLeft", "ArrowLeft", 37], left: ["ArrowLeft", "ArrowLeft", 37],
  arrowright: ["ArrowRight", "ArrowRight", 39], right: ["ArrowRight", "ArrowRight", 39],
  home: ["Home", "Home", 36], end: ["End", "End", 35], pageup: ["PageUp", "PageUp", 33], pgup: ["PageUp", "PageUp", 33],
  pagedown: ["PageDown", "PageDown", 34], pgdn: ["PageDown", "PageDown", 34],
};
for (let i = 1; i <= 12; i++) NAMED_KEYS[`f${i}`] = [`F${i}`, `F${i}`, 111 + i];
const PUNCTUATION = {
  ";": ["Semicolon", 186], "=": ["Equal", 187], ",": ["Comma", 188], "-": ["Minus", 189], ".": ["Period", 190],
  "/": ["Slash", 191], "`": ["Backquote", 192], "[": ["BracketLeft", 219], "\\": ["Backslash", 220],
  "]": ["BracketRight", 221], "'": ["Quote", 222], "+": ["Equal", 187],
};

function parseKey(spec) {
  const parts = spec === "+" ? ["+"] : spec.endsWith("++") ? [...spec.slice(0, -2).split("+"), "+"] : spec.split("+");
  const names = parts.map((part) => part.trim()).filter(Boolean);
  if (!names.length) fail("INVALID_ARGUMENT", `Unknown key ${JSON.stringify(spec)}.`);
  const last = names.length - 1;
  const mods = [];
  for (const name of names.slice(0, last)) {
    const modifier = MODIFIER_NAMES[name.toLowerCase()];
    if (!modifier) fail("INVALID_ARGUMENT", `${name} is not a modifier; write combinations like Control+A.`);
    mods.push(MODIFIERS[modifier]);
  }
  // A modifier on its own, e.g. "Shift".
  const lone = MODIFIER_NAMES[names[last].toLowerCase()];
  if (lone) return { mods: [...mods, MODIFIERS[lone]], main: null };
  const main = names[last];
  const shift = mods.some((mod) => mod.key === "Shift");
  const command = mods.some((mod) => mod.key === "Control" || mod.key === "Alt" || mod.key === "Meta");
  const named = NAMED_KEYS[main.toLowerCase()];
  if (named) {
    const [key, code, keyCode, text] = named;
    return { mods, main: { key, code, keyCode, text: command ? undefined : text } };
  }
  if ([...main].length !== 1) fail("INVALID_ARGUMENT", `Unknown key ${JSON.stringify(main)}.`, "Use a single character or a name such as Enter, Tab, Escape, ArrowDown, F5.");
  let key = main;
  let code = "";
  let keyCode = 0;
  if (/^[a-z]$/i.test(main)) {
    key = shift ? main.toUpperCase() : main.toLowerCase();
    code = `Key${main.toUpperCase()}`;
    keyCode = main.toUpperCase().charCodeAt(0);
  } else if (/^\d$/.test(main)) {
    code = `Digit${main}`;
    keyCode = main.charCodeAt(0);
  } else if (PUNCTUATION[main]) {
    [code, keyCode] = PUNCTUATION[main];
  }
  return { mods, main: { key, code, keyCode, text: command ? undefined : key } };
}

async function pressKey(tabId, parsed) {
  let modifiers = 0;
  for (const mod of parsed.mods) {
    modifiers |= mod.bit;
    await cdp(tabId, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: mod.key, code: mod.code, windowsVirtualKeyCode: mod.keyCode, modifiers });
  }
  try {
    if (parsed.main) {
      const { key, code, keyCode, text } = parsed.main;
      const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers };
      await cdp(tabId, "Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...base, ...(text ? { text, unmodifiedText: text } : {}) });
      await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
    }
  } finally {
    for (const mod of [...parsed.mods].reverse()) {
      modifiers &= ~mod.bit;
      await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: mod.key, code: mod.code, windowsVirtualKeyCode: mod.keyCode, modifiers }).catch(() => undefined);
    }
  }
}

// ---------- loading ----------

/** Resolves true if the tab is still loading when time runs out. */
function waitLoaded(tabId, timeoutMs, alreadyLoading = false) {
  return new Promise((resolve) => {
    let seenLoading = alreadyLoading;
    const done = (stillLoading) => {
      clearTimeout(timer);
      clearTimeout(grace);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(stillLoading);
    };
    const listener = (id, change) => {
      if (id !== tabId) return;
      if (change.status === "loading") seenLoading = true;
      if (change.status === "complete" && seenLoading) done(false);
    };
    chrome.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(() => done(true), timeoutMs);
    // A navigation inside the same document never reports loading.
    const grace = setTimeout(async () => {
      const tab = await getTab(tabId);
      if (!tab || (!seenLoading && tab.status === "complete")) done(false);
    }, 1500);
  });
}

async function navigation(tabId, start) {
  const loaded = waitLoaded(tabId, LOAD_TIMEOUT_MS);
  try {
    await start();
  } catch (error) {
    const message = String((error && error.message) || error);
    if (/history/i.test(message)) fail("NO_HISTORY", "There is no page to go to in that direction.");
    throw error;
  }
  return loaded;
}

// The page is live between calls. Keep only the latest rendered view and
// activity timestamp per owned tab, in memory, never in chrome.storage.
const streams = new Map();
const views = new Map();

function track(tabId, documentKey) {
  let stream = streams.get(tabId);
  if (stream?.documentKey !== documentKey) {
    stream = { documentKey, last: 0, wake: null };
    streams.set(tabId, stream);
    views.delete(tabId);
  }
  return stream;
}

chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || message?.type !== "page_changed") return;
  const stream = streams.get(sender.tab?.id);
  if (stream && stream.documentKey === message.documentKey) {
    stream.last = Date.now();
    stream.wake?.();
  }
});

function nextChange(stream, ms) {
  if (!stream) return sleep(ms);
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      stream.wake = null;
      resolve();
    }
    stream.wake = done;
  });
}

/** Brief quiet window for unplanned changes. Explicit waits have their own
 * completion signal and can start immediately. Timers live in the worker,
 * since background pages can throttle their own timers to one per second. */
async function settle(tabId, stream, request) {
  if (request.wait_for && request.wait_for.condition !== "page_loaded") return;
  const start = Date.now();
  const grace = request.action === "scroll" ? 80 : 45;
  for (;;) {
    const end = Math.min(start + 300, Math.max(start + grace, (stream?.last ?? 0) + 35));
    const remaining = end - Date.now();
    if (remaining <= 0) break;
    await nextChange(stream, remaining);
  }
  const tab = await getTab(tabId);
  if (tab?.status === "loading") await waitLoaded(tabId, 15_000, true);
}

// ---------- screenshots ----------

function base64ToBytes(data) {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}

/*
 * A background tab draws a frame for the capture, usually within a second. One
 * left hidden for a minute or more may not draw at all until it is shown, so it
 * is brought to the front of its window just for the capture, and the tab that
 * was there gets the front back.
 */
async function capture(tabId) {
  const params = { format: "jpeg", quality: 80, fromSurface: true };
  const background = cdp(tabId, "Page.captureScreenshot", params, BACKGROUND_SHOT_MS + FRONT_SHOT_MS);
  background.catch(() => undefined);
  const quick = await Promise.race([background.then((shot) => ({ shot }), (error) => ({ error })), sleep(BACKGROUND_SHOT_MS)]);
  if (quick?.shot) return quick.shot;
  if (quick?.error) throw quick.error;

  const tab = await getTab(tabId);
  if (!tab) fail("TAB_NOT_FOUND", `Tab ${tabId} is closed.`, "list_tabs shows the open tabs.");
  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  const notDrawn = new JobError(
    "SCREENSHOT_UNAVAILABLE",
    win?.state === "minimized"
      ? "The browser window is minimized, so it does not draw this tab."
      : "The browser is not drawing this tab (its window may be covered or off screen).",
    "show_tab brings the tab and its window to the front; then take the screenshot again.",
  );
  if (win?.state === "minimized") throw notDrawn;
  const front = tab.active ? null : (await chrome.tabs.query({ active: true, windowId: tab.windowId }))[0];
  if (front) await chrome.tabs.update(tabId, { active: true });
  try {
    const again = front ? cdp(tabId, "Page.captureScreenshot", params, FRONT_SHOT_MS) : background;
    return await Promise.any([background, again]);
  } catch (_) {
    throw notDrawn;
  } finally {
    if (front) await chrome.tabs.update(front.id, { active: true }).catch(() => undefined);
  }
}

/** The visible part of the page, sized in page pixels (at most SHOT_MAX_WIDTH wide). */
async function screenshot(tabId) {
  const metrics = await cdp(tabId, "Page.getLayoutMetrics");
  const viewport = metrics.cssVisualViewport || metrics.visualViewport || {};
  const shot = await capture(tabId);
  const cssWidth = viewport.clientWidth || 0;
  const cssHeight = viewport.clientHeight || 0;
  const bitmap = await createImageBitmap(new Blob([base64ToBytes(shot.data)], { type: "image/jpeg" }));
  let width = Math.round(cssWidth || bitmap.width);
  let height = Math.round(cssHeight || bitmap.height);
  if (width > SHOT_MAX_WIDTH) {
    height = Math.round((height * SHOT_MAX_WIDTH) / width);
    width = SHOT_MAX_WIDTH;
  }
  let data = shot.data;
  if (bitmap.width !== width || bitmap.height !== height) {
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext("2d").drawImage(bitmap, 0, 0, width, height);
    data = await blobToBase64(await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 }));
  }
  bitmap.close();
  const scale = cssWidth ? cssWidth / width : 1;
  registry.scales[tabId] = scale;
  save();
  return { mime_type: "image/jpeg", width, height, scale, data };
}

// ---------- waiting for a condition ----------

function describeWait(wait) {
  if (wait.element != null) return `element ${wait.element}`;
  if (wait.selector) return `selector ${JSON.stringify(wait.selector)}`;
  return wait.value ? JSON.stringify(wait.value) : "";
}

async function waitFor(tabId, wait, job) {
  const timeout = wait.timeout_ms ?? DEFAULT_WAIT_MS;
  const started = Date.now();
  for (;;) {
    if (job.cancelled) cancelled();
    const stream = streams.get(tabId);
    const before = stream?.last;
    let met = false;
    if (wait.condition === "url_contains" || wait.condition === "page_loaded") {
      const tab = await getTab(tabId);
      if (!tab) fail("TAB_NOT_FOUND", `Tab ${tabId} was closed while waiting.`);
      met = wait.condition === "page_loaded" ? tab.status === "complete" : (tab.url || tab.pendingUrl || "").includes(wait.value);
    } else {
      try {
        met = (await page(tabId, "check", wait)).met;
      } catch (error) {
        // A page that is navigating cannot answer yet; anything else is a real problem.
        if (!["PAGE_BUSY", "PAGE_ERROR", "PAGE_LOAD_FAILED"].includes(error.code)) throw error;
      }
    }
    const elapsed = Date.now() - started;
    if (met || elapsed >= timeout) return { condition: wait.condition, met, elapsed_ms: elapsed, detail: describeWait(wait) || undefined };
    // Recheck on a DOM event, including one racing the check. Polling is
    // still needed for CSS, JS property writes and document replacements.
    if (stream?.last === before) await nextChange(stream, Math.min(150, timeout - elapsed));
  }
}

// ---------- the page as text ----------

/** Pages there is nothing to read on, or that extensions may not read: a note instead of an error. */
function pageNote(tab, note) {
  const text = `Tab ${tab.id} · ${tab.title || "(no title)"}\n${tab.url || tab.pendingUrl || ""}\n\n${note}`;
  return { text, total_chars: 0, offset: 0, next_offset: null };
}

// Align unchanged lines in order. Each old line is consumed at most once,
// even on tables with thousands of identical rows. Line numbers refer to
// the old body, never to the bracketed element IDs.
function diffLines(previous, current) {
  if (previous === current) return "(no changes to the page text)";
  const old = previous ? previous.split("\n") : [];
  const fresh = current ? current.split("\n") : [];
  const positions = new Map();
  for (let i = old.length - 1; i >= 0; i--) {
    if (!positions.has(old[i])) positions.set(old[i], []);
    positions.get(old[i]).push(i);
  }
  const output = [];
  let from = 0, start = 0;
  for (let j = 0; j <= fresh.length; j++) {
    let anchor = old.length;
    if (j < fresh.length) {
      const candidates = positions.get(fresh[j]);
      while (candidates?.length && candidates.at(-1) < from) candidates.pop();
      if (!candidates?.length) continue;
      anchor = candidates.pop();
    }
    if (anchor > from || j > start) {
      output.push(`@@ old line ${from + 1} @@`);
      for (let i = from; i < anchor; i++) output.push("- " + old[i]);
      for (let i = start; i < j; i++) output.push("+ " + fresh[i]);
    }
    from = anchor + 1;
    start = j + 1;
  }
  return output.join("\n");
}

async function readPage(tab, request, viewportOnly) {
  if ((tab.url || tab.pendingUrl || "about:blank") === "about:blank") return pageNote(tab, "(blank page)");
  let view;
  try {
    view = await page(tab.id, "outline", {
      find: request.find,
      within: request.within,
      viewport_only: viewportOnly || !!request.viewport_only,
    });
  } catch (error) {
    if (error.code === "PAGE_LOAD_FAILED") return pageNote(tab, "The browser shows its error page: the site did not load.");
    if (error.code === "PAGE_NOT_SCRIPTABLE") return pageNote(tab, `${error.message} A screenshot still shows it.`);
    throw error;
  }
  track(tab.id, view.documentKey);
  const previous = views.get(tab.id);
  const entry = registry.tabs[tab.id];
  const revision = crypto.randomUUID().slice(0, 12);
  const header = `Tab ${tab.id} · ${view.title || "(no title)"}\n${view.url}\n${view.header} · revision ${revision}`;
  const body = view.body;
  const total = body.length;
  const max = request.max_chars || 15000;
  const offset = Math.min(request.offset || 0, total);
  let end = Math.min(total, offset + max);
  if (end < total) {
    const newline = body.lastIndexOf("\n", end);
    if (newline > offset + max / 2) end = newline;
  }
  let text = `${header}\n\n`;
  if (offset > 0) text += `… (from character ${offset})\n`;
  const slice = body.slice(offset, end);
  text += slice || (request.find ? `No lines contain ${JSON.stringify(request.find)}.` : "(no text on the page)");
  if (end < total) text += `\n… shown ${offset}–${end} of ${total} characters; continue with offset=${end}, or narrow with find, within or viewport_only.`;
  if (view.limited) text += "\n… the page is very large and was read only in part; narrow with within, find or viewport_only.";
  const result = { text, total_chars: total, offset, next_offset: end < total ? end : null, revision };
  // Never present an incomplete scan or a different filter as removed DOM.
  if (!entry || offset || end < total || view.limited) {
    views.delete(tab.id);
    return result;
  }
  const scope = JSON.stringify([entry.owner, view.documentKey, view.url, request.find, request.within, viewportOnly || !!request.viewport_only]);
  if (request.since && previous?.revision === request.since && previous.scope === scope) {
    const changes = diffLines(previous.body, body);
    const delta = `${header}\nChanges since ${request.since} (- removed, + added)\n\n${changes}`;
    if (delta.length < text.length) {
      result.text = delta;
      result.since = request.since;
      result.activity = view.revision - previous.activity;
    }
  }
  views.set(tab.id, { scope, revision, body, activity: view.revision });
  return result;
}

// ---------- jobs ----------

function cancelled() {
  fail("CANCELLED", "The request was cancelled.", "Read the page before deciding what to do next.");
}

function ownerOf(request) {
  const owner = request.owner;
  if (!owner || typeof owner.key !== "string" || !owner.key) fail("INVALID_ARGUMENT", "The request names no owner.");
  return { key: owner.key, label: clip(owner.label || "AI", 40) };
}

async function runBrowserJob(request, job) {
  await registryReady;
  const action = request.action;
  if (!BROWSER_ACTIONS.includes(action)) fail("UNSUPPORTED_ACTION", `This version of the extension cannot do ${action}.`, "Update the extension.");
  if (action === "capabilities") return capabilities();
  const owner = ownerOf(request);
  switch (action) {
    case "list_tabs":
      return listTabs(owner);
    case "open_tab":
      return openTab(owner, request, job);
    case "select_tab":
    case "claim_tab":
      return takeTab(owner, request, job);
    case "release_tab":
      return releaseTab(owner, request);
    case "close_tab":
      return closeTab(owner, request);
    case "show_tab":
      return showTab(owner, request);
    default:
      break;
  }
  const tab = await workingTab(owner, request.tab_id);
  return withTabLock(tab.id, () => {
    if (job.cancelled) cancelled();
    if (registry.tabs[tab.id]?.owner !== owner.key) fail("TAB_NOT_YOURS", "The tab was released.");
    return action === "sequence" ? sequence(owner, tab, request, job) : pageAction(owner, tab, request, job);
  });
}

function capabilities() {
  return {
    ok: true,
    action: "capabilities",
    browser: BROWSER,
    extension_version: VERSION,
    actions: BROWSER_ACTIONS,
    message: `${browserName()}, extension ${VERSION}. Actions: ${BROWSER_ACTIONS.join(", ")}.`,
  };
}

async function listTabs(owner) {
  const tabs = await chrome.tabs.query({});
  tabs.sort((a, b) => a.windowId - b.windowId || a.index - b.index);
  return { ok: true, action: "list_tabs", tabs: tabs.slice(0, 200).map((tab) => tabRow(tab, owner)) };
}

async function openTab(owner, request, job) {
  const mine = Object.values(registry.tabs).filter((entry) => entry.owner === owner.key && entry.kind === "opened").length;
  if (mine >= MAX_OWN_TABS) fail("TAB_LIMIT", `You already have ${MAX_OWN_TABS} tabs open.`, "close_tab the ones you no longer need.");
  let tab;
  try {
    tab = await chrome.tabs.create({ url: "about:blank", active: false });
  } catch (_) {
    // No browser window is open.
    const window = await chrome.windows.create({ url: "about:blank", focused: false });
    tab = window.tabs[0];
  }
  registry.tabs[tab.id] = { owner: owner.key, kind: "opened", used: Date.now() };
  ownerRecord(owner).current = tab.id;
  await save();
  await addToGroup(owner, tab);
  return withTabLock(tab.id, async () => {
    let message = `Opened tab ${tab.id}.`;
    if (request.url && request.url !== "about:blank") {
      const stillLoading = await navigation(tab.id, () => chrome.tabs.update(tab.id, { url: request.url }));
      if (stillLoading) message += " The page is still loading.";
    }
    return respond(owner, tab.id, request, job, { message });
  });
}

async function takeTab(owner, request, job) {
  const tabId = request.tab_id;
  const tab = await getTab(tabId);
  if (!tab) fail("TAB_NOT_FOUND", `There is no tab ${tabId}.`, "list_tabs shows the open tabs.");
  const entry = registry.tabs[tabId];
  let message;
  if (request.action === "select_tab") {
    checkStopped(owner, tabId);
    if (!entry || entry.owner !== owner.key) {
      fail("TAB_NOT_YOURS", `Tab ${tabId} is not one of yours.`, entry ? "Another assistant is using it." : "claim_tab it, but only if the user asked you to work in it.");
    }
    entry.used = Date.now();
    message = `Working in tab ${tabId} now.`;
  } else {
    if (entry && entry.owner !== owner.key && Date.now() - entry.used < TAKEOVER_AFTER_MS) {
      fail("TAB_IN_USE", `Tab ${tabId} is in use by another assistant (${registry.owners[entry.owner]?.label || "unknown"}).`, "Use another tab, or ask the user.");
    }
    delete registry.stopped[tabId];
    if (entry && entry.owner !== owner.key) dropView(tabId);
    const kind = entry && entry.owner === owner.key ? entry.kind : "claimed";
    registry.tabs[tabId] = { owner: owner.key, kind, used: Date.now() };
    message = kind === "claimed" ? `Claimed tab ${tabId}. It stays the user's: release_tab gives it back, and it cannot be closed by you.` : `Working in tab ${tabId} now.`;
  }
  ownerRecord(owner).current = tabId;
  await save();
  return withTabLock(tabId, () => respond(owner, tabId, request, job, { message }));
}

async function ownTabId(owner, request) {
  const tabId = request.tab_id ?? registry.owners[owner.key]?.current;
  if (tabId == null) fail("NO_TAB", "Name the tab with tab_id.", "list_tabs shows them.");
  const entry = registry.tabs[tabId];
  // A tab the user closed is forgotten, so without this it would read as someone else's.
  if (!entry && !(await getTab(tabId))) fail("TAB_NOT_FOUND", `Tab ${tabId} is closed.`, "list_tabs shows the open tabs.");
  if (!entry || entry.owner !== owner.key) fail("TAB_NOT_YOURS", `Tab ${tabId} is not one of yours.`, "list_tabs shows which tabs are yours.");
  return { tabId, entry };
}

async function releaseTab(owner, request) {
  const { tabId, entry } = await ownTabId(owner, request);
  forgetTab(tabId);
  await save();
  await detach(tabId);
  if (entry.kind === "opened") await chrome.tabs.ungroup(tabId).catch(() => undefined);
  return { ok: true, action: "release_tab", message: `Released tab ${tabId}; it stays open for the user.` };
}

async function closeTab(owner, request) {
  let own;
  try {
    own = await ownTabId(owner, request);
  } catch (error) {
    // Closed already, by the user or the browser: what the assistant wanted is done.
    if (error instanceof JobError && error.code === "TAB_NOT_FOUND") {
      return { ok: true, action: "close_tab", message: `Tab ${request.tab_id} was already closed.` };
    }
    throw error;
  }
  const { tabId, entry } = own;
  if (entry.kind !== "opened") fail("USER_TAB", `Tab ${tabId} is the user's.`, "release_tab gives it back; only tabs you opened can be closed.");
  await detach(tabId);
  await chrome.tabs.remove(tabId).catch(() => undefined);
  forgetTab(tabId);
  await save();
  return { ok: true, action: "close_tab", message: `Closed tab ${tabId}.` };
}

async function showTab(owner, request) {
  const { tabId } = await ownTabId(owner, request);
  const tab = await getTab(tabId);
  if (!tab) fail("TAB_NOT_FOUND", `Tab ${tabId} is closed.`);
  await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
  return { ok: true, action: "show_tab", message: `Tab ${tabId} is now in front of the user.`, tab: tabRow(await chrome.tabs.get(tabId), owner) };
}

/** Where to act: an element number, or x/y in screenshot pixels. */
function pointArgs(tabId, element, x, y, purpose, scroll = true) {
  return { element, x, y, scale: registry.scales[tabId] || 1, purpose, scroll };
}

async function sequence(owner, tab, request, job) {
  const entry = registry.tabs[tab.id];
  const steps = [];
  let stopped;
  const initial = await page(tab.id, "watch");
  const expected = { documentKey: initial.documentKey, url: initial.url };
  for (const step of request.steps) {
    if (job.cancelled) cancelled();
    if (registry.tabs[tab.id] !== entry) fail("TAB_NOT_YOURS", "The tab was released.");
    if (!INPUT_ACTIONS.has(step.action) && step.action !== "wait_for") fail("INVALID_ARGUMENT", "Invalid sequence step.");
    const started = Date.now();
    let result;
    try {
      result = await pageAction(owner, tab, { ...step, observe: false }, job, expected);
    } catch (error) {
      const advice = steps.length || job.dispatched ? " Inspect before retrying. Do not replay prior inputs." : "";
      fail(error.code || "BROWSER_ERROR", `Stopped at step ${steps.length + 1} (${step.action}): ${error.message}${advice}`,
        error.recovery, { ...error.details, steps });
    }
    steps.push({ action: step.action, message: result.message, wait: result.wait, elapsed_ms: Date.now() - started });
    if (result.wait && !result.wait.met) stopped = "the wait timed out";
    else if (steps.length < request.steps.length && result.opened_tabs) stopped = "a new tab opened";
    if (stopped) break;
  }
  const message = stopped ? `Stopped after step ${steps.length}: ${stopped}. Inspect before retrying.` : undefined;
  const result = await respond(owner, tab.id, request, job, { message, input: true });
  return { ...result, steps, completed: !stopped };
}

async function pageAction(owner, tab, request, job, expectedDocument) {
  const tabId = tab.id;
  const action = request.action;
  const opened = [];
  let message = null;
  let wait = null;
  let shot = null;
  let stream;
  const onPage = (operation, args) => page(tabId, operation, args, expectedDocument);
  if (INPUT_ACTIONS.has(action) || action === "wait_for") {
    const state = await onPage("watch").catch((error) => {
      if (expectedDocument || !["PAGE_NOT_SCRIPTABLE", "PAGE_LOAD_FAILED", "PAGE_BUSY"].includes(error.code)) throw error;
    });
    if (expectedDocument && (await getTab(tabId))?.status === "loading") {
      fail("PAGE_CHANGED", "The document changed. Read the new page before continuing.");
    }
    if (state) stream = track(tabId, state.documentKey);
    if (request.selector) request.element = await onPage("resolveSelector", { selector: request.selector });
  }
  await watchingNewTabs(tab, opened, async () => {
    if (job.cancelled) cancelled();
    if (registry.tabs[tabId]?.owner !== owner.key) fail("TAB_NOT_YOURS", "The tab was released.");
    switch (action) {
      case "inspect":
      case "wait_for":
        break;
      case "screenshot":
        shot = await screenshot(tabId);
        break;
      case "navigate": {
        const stillLoading = await navigation(tabId, () => chrome.tabs.update(tabId, { url: request.url }));
        message = `Opened ${request.url}.${stillLoading ? " The page is still loading." : ""}`;
        break;
      }
      case "back":
      case "forward":
      case "reload": {
        const start = { back: () => chrome.tabs.goBack(tabId), forward: () => chrome.tabs.goForward(tabId), reload: () => chrome.tabs.reload(tabId) }[action];
        const stillLoading = await navigation(tabId, start);
        message = `${{ back: "Went back", forward: "Went forward", reload: "Reloaded" }[action]}.${stillLoading ? " The page is still loading." : ""}`;
        break;
      }
      case "click":
      case "hover": {
        const target = await onPage("point", pointArgs(tabId, request.element, request.x, request.y, action));
        if (job.cancelled) cancelled();
        if (action === "click") await click(tabId, target, request.button || "left", request.click_count || 1, job, owner, expectedDocument);
        else {
          job.dispatched = true;
          await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: target.x, y: target.y });
        }
        const how = action === "hover" ? "Hovered over" : request.click_count === 2 ? "Double-clicked" : request.button === "right" ? "Right-clicked" : "Clicked";
        const where = target.target || "the page";
        message = request.element != null ? `${how} ${where}.` : `${how} at ${request.x},${request.y} (${where}).`;
        break;
      }
      case "type_text": {
        const field = await onPage("prepareTyping", { element: request.element, replace: request.replace !== false });
        if (job.cancelled) cancelled();
        job.dispatched = true;
        await cdp(tabId, "Input.insertText", { text: request.text });
        const value = await onPage("valueOf", { number: field.number }).catch(() => null);
        message = `Typed into ${field.target}${value ? `; it now holds ${value}` : ""}.`;
        break;
      }
      case "press_key": {
        const parsed = parseKey(request.key);
        const focused = request.element != null ? await onPage("focusElement", { element: request.element }) : null;
        if (job.cancelled) cancelled();
        job.dispatched = true;
        await pressKey(tabId, parsed);
        message = `Pressed ${request.key}${focused ? ` in ${focused.target}` : ""}.`;
        break;
      }
      case "scroll": {
        const result = await onPage("scroll", {
          ...pointArgs(tabId, request.element, request.x, request.y, "scroll"),
          dx: request.scroll_x,
          dy: request.scroll_y,
        });
        job.dispatched = true;
        message = result.moved
          ? `Scrolled ${result.what} to ${result.after.y} of ${result.max_y} px${result.after.x ? ` (${result.after.x} px across)` : ""}.`
          : `${result.what} did not move: it is already at that end.`;
        break;
      }
      case "select_option": {
        const result = await onPage("selectOption", { element: request.element, option: request.option });
        job.dispatched = true;
        message = `Chose ${JSON.stringify(result.label)} in ${result.target}.`;
        break;
      }
      case "drag": {
        const { from, to } = await onPage("dragPoints", {
          from: { element: request.element, x: request.x, y: request.y },
          to: { element: request.to_element, x: request.to_x, y: request.to_y },
          scale: registry.scales[tabId] || 1,
        });
        if (job.cancelled) cancelled();
        await drag(tabId, from, to, job);
        message = `Dragged ${from.target || `from ${request.x},${request.y}`} to ${to.target || `${request.to_x},${request.to_y}`}.`;
        break;
      }
      default:
        fail("UNSUPPORTED_ACTION", `Unknown action ${action}.`);
    }
    if (INPUT_ACTIONS.has(action)) await settle(tabId, stream, request);
  });
  if (request.wait_for) wait = await waitFor(tabId, request.wait_for, job);
  if (opened.length) {
    const list = opened.join(", ");
    message = `${message ? `${message} ` : ""}This opened new tab ${list}; it is yours now (select_tab to work in it).`;
  }
  const result = await respond(owner, tabId, request, job, { message, wait, shot, input: INPUT_ACTIONS.has(action) || !!wait });
  if (opened.length) result.opened_tabs = opened;
  return result;
}

async function respond(owner, tabId, request, job, { message, wait, shot, input }) {
  const tab = await getTab(tabId);
  if (!tab) fail("TAB_NOT_FOUND", `Tab ${tabId} closed during the action.`, "list_tabs shows the open tabs.");
  if (job.cancelled) cancelled();
  if (registry.tabs[tabId]?.owner !== owner.key) fail("TAB_NOT_YOURS", "The tab was released.");
  const result = { ok: true, action: request.action, tab: tabRow(tab, owner) };
  if (message) result.message = message;
  if (wait) result.wait = wait;
  if (input) result.input_dispatched = !!job.dispatched;
  if (shot) result.screenshot = shot;
  if (request.observe) {
    // A screenshot lists what it shows.
    result.page = await readPage(tab, request, request.action === "screenshot");
  }
  return result;
}
