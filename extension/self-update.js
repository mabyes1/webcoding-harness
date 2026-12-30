"use strict";

// Reloads the extension when its folder holds another version than the one
// that is running, e.g. after git pull. For an unpacked extension Chrome reads
// files from disk on every request, but keeps running the old code until a
// reload. In a packed extension the two versions are always the same.

/** A reload forgets which tabs belong to which assistant, so wait until they are done with the browser. */
const UPDATE_QUIET_MS = 120000;
const UPDATE_SEEN_KEY = "updateSeen";

let lastBrowserJobAt = 0;

/** Called for every alarm. `busy` says whether something is running right now. */
async function reloadIfUpdated(busy) {
  let version;
  try {
    const response = await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" });
    version = (await response.json()).version;
  } catch (_) {
    // Being written at this moment, or broken. The running code keeps working.
    return;
  }
  if (!version || version === chrome.runtime.getManifest().version) return;
  // Seen by an earlier check too: whatever is changing the files has had time to finish.
  const { [UPDATE_SEEN_KEY]: seen } = await chrome.storage.session.get({ [UPDATE_SEEN_KEY]: null });
  if (seen !== version) {
    await chrome.storage.session.set({ [UPDATE_SEEN_KEY]: version });
    return;
  }
  if (busy() || Date.now() - lastBrowserJobAt < UPDATE_QUIET_MS) return;
  chrome.runtime.reload();
}
