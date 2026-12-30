"use strict";

// Runs inside web pages, in the extension's isolated world: page scripts can
// neither see nor change it. It writes the page as text with numbered
// elements, and finds those elements again for the background worker. It is
// loaded once per document; the numbers stay with their elements until the
// page goes away.

(() => {
  if (globalThis.__webcodingAgent) return;

  const MAX_NODES = 60000;
  const MAX_MS = 2500;
  const NAME_CHARS = 100;
  const VALUE_CHARS = 200;
  const MAX_OPTIONS = 50;

  // One observer per live document. Only send wakeups, never raw DOM, field
  // values or mutation records. The worker reads a fresh outline at a boundary.
  const documentKey = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
  const observeOptions = { subtree: true, childList: true, characterData: true, attributes: true };
  const events = ["input", "change", "focusin", "focusout", "scroll", "transitionend", "animationend"];
  const observer = new MutationObserver(changed);
  let active = false;
  let expiry;
  let trailing;
  let lastSent = -Infinity;
  let revision = 0;

  function changed() {
    revision++;
    notifyWorker();
  }

  function notifyWorker() {
    clearTimeout(trailing);
    const now = performance.now();
    if (now - lastSent < 16) {
      trailing = setTimeout(notifyWorker, 16 - (now - lastSent));
      return;
    }
    lastSent = now;
    try {
      chrome.runtime.sendMessage({ type: "page_changed", documentKey }).catch(stopWatching);
    } catch {
      stopWatching();
    }
  }

  function stopWatching() {
    clearTimeout(expiry);
    clearTimeout(trailing);
    active = false;
    observer.disconnect();
    for (const name of events) document.removeEventListener(name, changed, true);
  }

  function watch() {
    if (!active) {
      active = true;
      observer.observe(document, observeOptions);
      for (const name of events) document.addEventListener(name, changed, true);
    }
    clearTimeout(expiry);
    expiry = setTimeout(stopWatching, 120000);
    lastSent = -Infinity;
    return { documentKey, revision, url: location.href };
  }

  addEventListener("pagehide", stopWatching);

  // ---------- numbers ----------

  const numbers = new WeakMap();
  const byNumber = new Map();
  let nextNumber = 1;

  function numberOf(element) {
    let n = numbers.get(element);
    if (!n) {
      n = nextNumber++;
      numbers.set(element, n);
      byNumber.set(n, new WeakRef(element));
      if (byNumber.size > 20000) {
        for (const [key, ref] of byNumber) if (!ref.deref()?.isConnected) byNumber.delete(key);
      }
    }
    return n;
  }

  function elementOf(n) {
    const element = byNumber.get(n)?.deref();
    return element && element.isConnected ? element : null;
  }

  class PageError extends Error {
    constructor(code, message, recovery, details) {
      super(message);
      this.code = code;
      this.recovery = recovery;
      this.details = details;
    }
  }

  function gone(n) {
    return new PageError(
      "ELEMENT_NOT_FOUND",
      `Element ${n} is no longer on the page.`,
      "Read the page again with inspect and use the new numbers.",
    );
  }

  // ---------- small helpers ----------

  const clean = (text, max) => {
    const value = String(text ?? "").replace(/\s+/g, " ").trim();
    return max && value.length > max ? `${value.slice(0, max - 1)}…` : value;
  };
  const quote = (text) => JSON.stringify(text);

  function shadowOf(element) {
    if (element.shadowRoot) return element.shadowRoot;
    // Closed shadow roots are reachable from extensions only.
    if (element.localName.includes("-") && globalThis.chrome?.dom?.openOrClosedShadowRoot) {
      try {
        return chrome.dom.openOrClosedShadowRoot(element) || null;
      } catch (_) {
        return null;
      }
    }
    return null;
  }

  /** The parent across shadow boundaries. */
  function parentOf(node) {
    if (node.parentElement) return node.parentElement;
    const root = node.parentNode;
    return root && root.nodeType === Node.DOCUMENT_FRAGMENT_NODE && root.host ? root.host : null;
  }

  function composedContains(ancestor, node) {
    for (let current = node; current; current = parentOf(current)) if (current === ancestor) return true;
    return false;
  }

  function deepElementFromPoint(x, y) {
    let hit = document.elementFromPoint(x, y);
    for (let depth = 0; hit && depth < 20; depth++) {
      const shadow = shadowOf(hit);
      const inner = shadow?.elementFromPoint?.(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  }

  function deepActiveElement() {
    let active = document.activeElement;
    for (let depth = 0; active && depth < 20; depth++) {
      const inner = shadowOf(active)?.activeElement;
      if (!inner) break;
      active = inner;
    }
    return active && active !== document.body && active !== document.documentElement ? active : null;
  }

  const TEXT_TYPES = new Set(["text", "search", "email", "url", "tel", "number", "password"]);

  function isTextField(element) {
    if (element.tagName === "TEXTAREA") return true;
    if (element.tagName === "INPUT") return TEXT_TYPES.has(element.type);
    return element.isContentEditable;
  }

  function isDisabled(element) {
    return !!element.disabled || element.getAttribute("aria-disabled") === "true";
  }

  function isShown(element) {
    if (!element.isConnected) return false;
    if (element.checkVisibility && !element.checkVisibility({ checkVisibilityCSS: true })) return false;
    const rect = element.getBoundingClientRect();
    return rect.width >= 1 && rect.height >= 1;
  }

  // ---------- roles and names ----------

  const ROLES = new Set([
    "button", "link", "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio",
    "option", "combobox", "textbox", "searchbox", "slider", "spinbutton", "treeitem", "listbox",
  ]);
  const INPUT_ROLES = {
    button: "button", submit: "button", reset: "button", image: "button", checkbox: "checkbox", radio: "radio",
    range: "slider", number: "spinbutton", search: "searchbox", password: "password", file: "file upload",
    color: "color", date: "date", "datetime-local": "date", month: "date", week: "date", time: "time",
  };

  function roleOf(element) {
    const attribute = (element.getAttribute("role") || "").trim().split(/\s+/)[0].toLowerCase();
    if (ROLES.has(attribute)) return attribute;
    switch (element.tagName) {
      case "A":
      case "AREA":
        return element.hasAttribute("href") ? "link" : null;
      case "BUTTON":
      case "SUMMARY":
        return "button";
      case "SELECT":
        return element.multiple || element.size > 1 ? "listbox" : "combobox";
      case "TEXTAREA":
        return "textbox";
      case "INPUT":
        return element.type === "hidden" ? null : INPUT_ROLES[element.type] || "textbox";
      default:
        break;
    }
    if (element.isContentEditable && !parentOf(element)?.isContentEditable) return "textbox";
    return null;
  }

  /** A label's own words, without the text of the control inside it. */
  function labelText(label, control) {
    let text = "";
    const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (control.contains(node)) continue;
      const parent = node.parentElement;
      if (parent && (parent.tagName === "OPTION" || parent.tagName === "SCRIPT" || parent.tagName === "STYLE")) continue;
      text += ` ${node.data}`;
    }
    return text;
  }

  function boundedText(element) {
    const raw = element.textContent || "";
    return raw.length > 3000 ? raw.slice(0, 400) : element.innerText || raw;
  }

  function nameOf(element) {
    let name = "";
    const ids = element.getAttribute("aria-labelledby");
    if (ids) {
      const root = element.getRootNode();
      name = ids
        .split(/\s+/)
        .map((id) => (root.getElementById ? root.getElementById(id) : null) || document.getElementById(id))
        .filter(Boolean)
        .map((labelElement) => labelElement.innerText || labelElement.textContent)
        .join(" ");
    }
    if (!clean(name)) name = element.getAttribute("aria-label") || "";
    if (!clean(name) && element.labels?.length) name = [...element.labels].map((label) => labelText(label, element)).join(" ");
    if (!clean(name) && element.tagName === "INPUT") {
      if (element.type === "submit" || element.type === "button" || element.type === "reset") {
        name = element.value || (element.type === "submit" ? "Submit" : element.type === "reset" ? "Reset" : "");
      } else if (element.type === "image") {
        name = element.alt;
      }
    }
    if (!clean(name) && !isTextField(element) && element.tagName !== "SELECT") name = boundedText(element);
    if (!clean(name)) {
      const inner = element.querySelector?.("img[alt], [aria-label], svg title");
      if (inner) name = inner.getAttribute("alt") || inner.getAttribute("aria-label") || inner.textContent;
    }
    if (!clean(name)) name = element.getAttribute("title") || "";
    if (!clean(name) && isTextField(element)) {
      name = element.getAttribute("placeholder") || element.getAttribute("aria-placeholder") || "";
    }
    return clean(name, NAME_CHARS);
  }

  function shortHref(href) {
    if (!href || /^javascript:/i.test(href)) return "";
    try {
      const url = new URL(href, location.href);
      if (url.href === `${location.href.split("#")[0]}#`) return "";
      const text = url.origin === location.origin ? `${url.pathname}${url.search}${url.hash}` : `${url.host}${url.pathname}${url.search}`;
      return clean(text, 100);
    } catch (_) {
      return "";
    }
  }

  function statesOf(element, role) {
    const states = [];
    if (isDisabled(element)) states.push("disabled");
    const toggle = role === "checkbox" || role === "radio" || role === "switch" || role === "menuitemcheckbox" || role === "menuitemradio";
    if (toggle) {
      const native = element.tagName === "INPUT" && (element.type === "checkbox" || element.type === "radio");
      const checked = native ? (element.indeterminate ? "mixed" : String(element.checked)) : element.getAttribute("aria-checked");
      states.push(checked === "true" ? "checked" : checked === "mixed" ? "mixed" : "unchecked");
    }
    const expanded = element.getAttribute("aria-expanded");
    if (expanded === "true") states.push("expanded");
    else if (expanded === "false") states.push("collapsed");
    if (element.getAttribute("aria-selected") === "true") states.push("selected");
    const pressed = element.getAttribute("aria-pressed");
    if (pressed === "true" || pressed === "mixed") states.push("pressed");
    if (element.readOnly && isTextField(element)) states.push("readonly");
    if (element.required || element.getAttribute("aria-required") === "true") states.push("required");
    if (element.getAttribute("aria-invalid") === "true") states.push("invalid");
    return states;
  }

  /** One line for an element, e.g. `[12] button "Save" (disabled)`. */
  function describe(element, role, focused, stateSource = element) {
    const n = numberOf(element);
    const name = nameOf(element);
    let line = `[${n}] ${role}`;
    if (name) line += ` ${quote(name)}`;
    if (role === "password") {
      line += element.value ? " (filled)" : " (empty)";
    } else if (element.tagName === "SELECT") {
      const options = [...element.options];
      const chosen = options.filter((option) => option.selected).map((option) => quote(clean(option.label || option.text, 60)));
      line += ` = ${chosen.length ? chosen.join(", ") : "(none)"}`;
      const listed = options
        .slice(0, MAX_OPTIONS)
        .map((option) => quote(clean(option.label || option.text, 60)) + (option.disabled ? " (disabled)" : ""));
      line += ` options: ${listed.join(", ")}${options.length > MAX_OPTIONS ? `, … (+${options.length - MAX_OPTIONS} more)` : ""}`;
    } else if (element.tagName === "INPUT" || element.tagName === "TEXTAREA") {
      if (isTextField(element) || role === "date" || role === "time" || role === "slider" || role === "color") {
        if (element.value) line += ` = ${quote(clean(element.value, VALUE_CHARS))}`;
        else if (element.placeholder && clean(element.placeholder, NAME_CHARS) !== name) {
          line += ` placeholder ${quote(clean(element.placeholder, 80))}`;
        }
      }
    } else if (element.isContentEditable) {
      const value = clean(element.innerText, VALUE_CHARS);
      line += value ? ` = ${quote(value)}` : " (empty)";
    } else if (role === "link") {
      const href = shortHref(element.getAttribute("href"));
      if (href) line += ` → ${href}`;
    }
    const states = statesOf(stateSource, role);
    if (focused) states.push("focused");
    if (states.length) line += ` (${states.join(", ")})`;
    return line;
  }

  function shortDescription(element) {
    const role = roleOf(element) || element.tagName.toLowerCase();
    const name = nameOf(element);
    return `[${numberOf(element)}] ${role}${name ? ` ${quote(clean(name, 60))}` : ""}`;
  }

  function nearestInteractive(element) {
    let current = element;
    for (let depth = 0; current && depth < 12; depth++, current = parentOf(current)) {
      if (roleOf(current)) return current;
    }
    return element;
  }

  // ---------- the page as text ----------

  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "TITLE", "OPTION", "DATALIST"]);
  const DIALOG_ROLES = new Set(["dialog", "alertdialog"]);

  function outline(options) {
    const state = watch();
    const started = performance.now();
    const viewportOnly = !!options.viewport_only;
    const width = innerWidth;
    const height = innerHeight;
    const focused = deepActiveElement();
    const lines = [];
    let line = "";
    let scanned = 0;
    let limited = false;

    const flush = (prefix = "") => {
      const text = line.replace(/\s+/g, " ").trim();
      if (text) lines.push(prefix + text);
      line = "";
    };
    const inView = (rect) => rect.bottom > 0 && rect.right > 0 && rect.top < height && rect.left < width;

    function visitChildren(element, context) {
      const shadow = shadowOf(element);
      if (shadow) {
        observer.observe(shadow, observeOptions);
        for (const child of shadow.childNodes) visit(child, context);
        return;
      }
      if (element.tagName === "SLOT") {
        const assigned = element.assignedNodes();
        for (const child of assigned.length ? assigned : element.childNodes) visit(child, context);
        return;
      }
      for (const child of element.childNodes) visit(child, context);
    }

    function visit(node, context) {
      if (limited) return;
      if (node.nodeType === Node.TEXT_NODE) {
        if (!context.text) return;
        line += node.data;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const element = node;
      scanned += 1;
      if (scanned > MAX_NODES || (scanned % 400 === 0 && performance.now() - started > MAX_MS)) {
        limited = true;
        return;
      }
      if (SKIP.has(element.tagName)) return;
      if (element instanceof SVGElement) return;
      const style = getComputedStyle(element);
      const display = style.display;
      if (display === "none") return;
      const hidden = style.visibility !== "visible";
      let shown = context.shown;
      let rect = null;
      if (display !== "contents") {
        rect = element.getBoundingClientRect();
        if (viewportOnly) shown = inView(rect) && rect.width > 0 && rect.height > 0;
      }
      const pointer = style.cursor === "pointer";
      const tag = element.tagName;
      const block = display !== "contents" && !display.startsWith("inline");
      const child = { text: context.text && !hidden && shown, shown, pointer, inside: context.inside };

      // Frames: their content is another document, read only through a screenshot.
      if (tag === "IFRAME" || tag === "FRAME" || tag === "EMBED" || tag === "OBJECT") {
        if (!hidden && shown && rect && rect.width > 20 && rect.height > 20) {
          flush();
          const title = clean(element.getAttribute("title") || element.getAttribute("name"), 60);
          let host = "";
          try {
            host = new URL(element.getAttribute("src") || element.getAttribute("data") || "", location.href).host;
          } catch (_) {
            host = "";
          }
          lines.push(`[frame${title ? ` ${quote(title)}` : ""}${host ? ` from ${host}` : ""}: not readable here; use a screenshot and x/y]`);
        }
        return;
      }

      let role = roleOf(element);
      // A label whose control is hidden stands in for that control, as custom checkboxes do.
      let stateSource = element;
      if (!role && tag === "LABEL" && element.control) {
        const control = element.control;
        if (getComputedStyle(control).display === "none" || control.getClientRects().length === 0) {
          role = roleOf(control);
          stateSource = control;
        } else {
          // The control carries the label's words as its name.
          child.text = false;
        }
      }
      // Elements that only show a hand cursor: the outermost one is clickable.
      if (!role && pointer && !context.pointer && !context.inside && tag !== "LABEL" && tag !== "BODY" && tag !== "HTML") {
        role = "clickable";
      }
      if (role && !hidden && rect && rect.width >= 1 && rect.height >= 1 && (!viewportOnly || shown)) {
        flush();
        lines.push(describe(element, role, element === focused, stateSource));
        // Fields and lists are fully described by their line.
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || element.isContentEditable) return;
        child.text = false;
        child.inside = true;
        visitChildren(element, child);
        return;
      }

      if (tag === "BR") {
        flush();
        return;
      }
      if (tag === "IMG") {
        const alt = clean(element.getAttribute("alt"), 80);
        if (alt && child.text) line += ` (image: ${alt}) `;
        return;
      }

      const heading = /^H[1-6]$/.test(tag) ? Number(tag[1]) : element.getAttribute("role") === "heading" ? Number(element.getAttribute("aria-level")) || 2 : 0;
      const dialog = (tag === "DIALOG" && element.open) || DIALOG_ROLES.has((element.getAttribute("role") || "").toLowerCase());
      if (dialog && !hidden && shown) {
        flush();
        const name = clean(element.getAttribute("aria-label") || "", 60);
        lines.push(`[dialog${name ? ` ${quote(name)}` : ""}]`);
      }
      if (display === "table-cell" && line.trim()) line += " | ";
      if (block || heading || dialog) flush();
      visitChildren(element, child);
      if (heading) flush(`${"#".repeat(Math.min(6, heading))} `);
      else if (display === "list-item") flush("- ");
      else if (block) flush();
      if (dialog && !hidden && shown) {
        flush();
        lines.push("[end of dialog]");
      }
    }

    let roots = [document.body || document.documentElement];
    if (options.within) {
      try {
        roots = [...document.querySelectorAll(options.within)].slice(0, 50);
      } catch (_) {
        throw new PageError("INVALID_ARGUMENT", `within is not a valid CSS selector: ${options.within}`);
      }
      if (!roots.length) {
        throw new PageError("SELECTOR_NOT_FOUND", `Nothing on the page matches ${options.within}.`, "Leave out within, or use find to search the text.");
      }
    }
    for (const root of roots) {
      visit(root, { text: true, shown: true, pointer: false, inside: false });
      flush();
    }

    let body = lines;
    if (options.find) {
      const needle = options.find.toLowerCase();
      body = lines.filter((text) => text.toLowerCase().includes(needle));
    }
    const scroller = document.scrollingElement || document.documentElement;
    const maxY = Math.max(0, Math.round(scroller.scrollHeight - innerHeight));
    let header = `Viewport ${width}×${height} · scrolled ${Math.round(scrollY)} of ${maxY} px`;
    if (focused) header += ` · focus ${shortDescription(focused)}`;
    if (options.find) header += ` · ${body.length} lines contain ${quote(options.find)}`;
    return {
      ...state,
      title: document.title,
      url: location.href,
      header,
      body: body.join("\n"),
      limited,
    };
  }

  // ---------- finding a point to act on ----------

  function isLabelFor(hit, element) {
    for (let current = hit, depth = 0; current && depth < 6; depth++, current = parentOf(current)) {
      if (current.tagName === "LABEL") return current.control === element;
    }
    return false;
  }

  function clamp(value, low, high) {
    return Math.min(Math.max(value, low), high);
  }

  /** A point inside the element where a click lands on it, scrolling it into view first if needed. */
  function reachablePoint(element, scroll) {
    let rect = element.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) {
      const first = [...element.getClientRects()].find((box) => box.width >= 1 && box.height >= 1);
      if (!first) return { invisible: true };
      rect = first;
    }
    const inside = rect.top >= 0 && rect.left >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth;
    if (!inside) {
      if (!scroll) return { offscreen: true };
      element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      rect = element.getBoundingClientRect();
    }
    let firstHit = null;
    for (const fy of [0.5, 0.3, 0.7]) {
      for (const fx of [0.5, 0.25, 0.75]) {
        const x = clamp(rect.left + rect.width * fx, 0, innerWidth - 1);
        const y = clamp(rect.top + rect.height * fy, 0, innerHeight - 1);
        if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;
        const hit = deepElementFromPoint(x, y);
        if (!hit) continue;
        const lands =
          hit === element ||
          composedContains(element, hit) ||
          isLabelFor(hit, element) ||
          (composedContains(hit, element) && getComputedStyle(element).pointerEvents === "none");
        if (lands) return { x, y };
        firstHit = firstHit || hit;
      }
    }
    return { coveredBy: firstHit };
  }

  function point({ element: n, x, y, scale, purpose, scroll = true }) {
    if (n != null) {
      const element = elementOf(n);
      if (!element) throw gone(n);
      if (purpose === "click" && isDisabled(element)) {
        throw new PageError("ELEMENT_DISABLED", `Element ${n} (${shortDescription(element)}) is disabled.`, "Read the page to see what it is waiting for, e.g. a required field.");
      }
      let found = reachablePoint(element, scroll);
      // A real checkbox hidden behind its custom look: click its label instead.
      if ((found.coveredBy || found.invisible) && element.labels?.length) {
        for (const label of element.labels) {
          const alternative = reachablePoint(label, scroll);
          if (alternative.x !== undefined) {
            found = alternative;
            break;
          }
        }
      }
      if (found.invisible) {
        throw new PageError("ELEMENT_NOT_VISIBLE", `Element ${n} (${shortDescription(element)}) has no size on screen.`, "Read the page again; it may have been hidden.");
      }
      if (found.offscreen) {
        throw new PageError("ELEMENT_OFFSCREEN", `Element ${n} is not fully on screen.`, "Scroll so that both elements are visible, then try again.");
      }
      if (found.coveredBy) {
        const cover = shortDescription(nearestInteractive(found.coveredBy));
        throw new PageError(
          "ELEMENT_COVERED",
          `Element ${n} (${shortDescription(element)}) is covered by ${cover}.`,
          "Close or move what covers it (a dialog or banner?), or click by x/y from a screenshot.",
          { covered_by: cover },
        );
      }
      return { x: found.x, y: found.y, target: shortDescription(element) };
    }
    const cssX = x * (scale || 1);
    const cssY = y * (scale || 1);
    if (!(cssX >= 0 && cssY >= 0 && cssX < innerWidth && cssY < innerHeight)) {
      throw new PageError("POINT_OUTSIDE", `Point ${x},${y} is outside the visible page.`, "Use x/y from the latest screenshot.");
    }
    const hit = deepElementFromPoint(cssX, cssY);
    return { x: cssX, y: cssY, target: hit ? shortDescription(nearestInteractive(hit)) : null };
  }

  /** Both ends of a drag, on screen together. */
  function dragPoints({ from, to, scale }) {
    const start = from.element != null ? elementOf(from.element) : null;
    const end = to.element != null ? elementOf(to.element) : null;
    if (from.element != null && !start) throw gone(from.element);
    if (to.element != null && !end) throw gone(to.element);
    if (start && end) {
      const a = start.getBoundingClientRect();
      const b = end.getBoundingClientRect();
      const top = Math.min(a.top, b.top);
      const bottom = Math.max(a.bottom, b.bottom);
      if (bottom - top > innerHeight) {
        throw new PageError(
          "ELEMENT_OFFSCREEN",
          "The two elements are too far apart to be on screen together.",
          "Drag in steps, scrolling in between, or use x/y from a screenshot.",
        );
      }
      if (top < 0 || bottom > innerHeight) {
        const delta = Math.round((top + bottom) / 2 - innerHeight / 2);
        let box = null;
        for (let current = parentOf(start); current && current !== document.body && current !== document.documentElement; current = parentOf(current)) {
          if (current.contains(end) && canScroll(current, 0, delta)) {
            box = current;
            break;
          }
        }
        if (box) box.scrollBy({ top: delta, behavior: "instant" });
        else window.scrollBy({ top: delta, behavior: "instant" });
      }
    }
    // Screenshot points refer to the screen as it is, so nothing scrolls for them.
    return {
      from: point({ ...from, scale, purpose: "drag", scroll: !!start && !end }),
      to: point({ ...to, scale, purpose: "drop", scroll: false }),
    };
  }

  // ---------- typing, choosing, scrolling ----------

  function isEditable(element) {
    if (!element) return false;
    if (element.tagName === "TEXTAREA") return true;
    if (element.tagName === "INPUT") return TEXT_TYPES.has(element.type) || ["date", "time", "datetime-local", "month", "week"].includes(element.type);
    return element.isContentEditable;
  }

  function prepareTyping({ element: n, replace }) {
    let element = n != null ? elementOf(n) : deepActiveElement();
    if (n != null && !element) throw gone(n);
    if (element && !isEditable(element)) {
      const inner = element.querySelector?.('input, textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]');
      if (inner && isEditable(inner)) element = inner;
    }
    if (!isEditable(element)) {
      throw new PageError(
        "NOT_EDITABLE",
        n != null ? `Element ${n} is not a text field.` : "No text field has the focus.",
        "Give element= with the number of a text field.",
      );
    }
    if (element.tagName === "INPUT" && element.type === "password") {
      throw new PageError("PASSWORD_FIELD", "Password fields are not typed into.", "Ask the user to type the password themselves.");
    }
    if (element.disabled || element.readOnly) {
      throw new PageError("NOT_EDITABLE", `${shortDescription(element)} is ${element.disabled ? "disabled" : "read-only"}.`);
    }
    if (n != null) {
      const rect = element.getBoundingClientRect();
      if (rect.top < 0 || rect.bottom > innerHeight) element.scrollIntoView({ block: "center", behavior: "instant" });
      element.focus({ preventScroll: true });
    }
    const active = deepActiveElement();
    if (!active || !(active === element || composedContains(element, active))) {
      throw new PageError("FOCUS_FAILED", `${shortDescription(element)} did not take the focus.`, "Click it first, then type without element.");
    }
    const field = element.tagName === "INPUT" || element.tagName === "TEXTAREA";
    if (replace) {
      if (field) {
        element.select();
      } else {
        const range = document.createRange();
        range.selectNodeContents(element);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
    } else if (n != null) {
      // With a named field, add to the end of what it holds.
      if (field) {
        try {
          element.setSelectionRange(element.value.length, element.value.length);
        } catch (_) {
          /* not every input type has a caret */
        }
      } else {
        const range = document.createRange();
        range.selectNodeContents(element);
        range.collapse(false);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
    return { number: numberOf(element), target: shortDescription(element) };
  }

  function valueOf({ number }) {
    const element = elementOf(number);
    if (!element) return null;
    const value = element.tagName === "INPUT" || element.tagName === "TEXTAREA" ? element.value : element.innerText;
    return quote(clean(value, VALUE_CHARS));
  }

  function focusElement({ element: n }) {
    const element = elementOf(n);
    if (!element) throw gone(n);
    element.focus({ preventScroll: false });
    const active = deepActiveElement();
    if (!active || !(active === element || composedContains(element, active))) {
      throw new PageError("FOCUS_FAILED", `${shortDescription(element)} did not take the focus.`, "Click it first, then press the key without element.");
    }
    return { target: shortDescription(element) };
  }

  function selectOption({ element: n, option }) {
    const element = elementOf(n);
    if (!element) throw gone(n);
    if (element.tagName !== "SELECT") {
      throw new PageError(
        "NOT_A_LIST",
        `${shortDescription(element)} is not a plain drop-down list.`,
        "Click it to open it, then click the option that appears.",
      );
    }
    if (isDisabled(element)) throw new PageError("ELEMENT_DISABLED", `${shortDescription(element)} is disabled.`);
    const options = [...element.options].filter((item) => !item.disabled && !item.parentElement?.disabled);
    const wanted = clean(option);
    let matches = options.filter((item) => item.value === option);
    if (!matches.length) matches = options.filter((item) => clean(item.label || item.text) === wanted);
    if (!matches.length) matches = options.filter((item) => clean(item.label || item.text).toLowerCase() === wanted.toLowerCase());
    if (matches.length !== 1) {
      const available = options.slice(0, 30).map((item) => quote(clean(item.label || item.text, 60))).join(", ");
      throw new PageError(
        matches.length ? "OPTION_AMBIGUOUS" : "OPTION_NOT_FOUND",
        `${matches.length ? "Several options" : "No option"} of ${shortDescription(element)} match ${quote(option)}.`,
        `Use the exact text of one option: ${available}${options.length > 30 ? ", …" : ""}.`,
      );
    }
    const chosen = matches[0];
    element.focus({ preventScroll: true });
    element.value = chosen.value;
    chosen.selected = true;
    element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return { target: shortDescription(element), label: clean(chosen.label || chosen.text, 80) };
  }

  function canScroll(element, dx, dy) {
    const style = getComputedStyle(element);
    const y =
      dy &&
      /(auto|scroll|overlay)/.test(style.overflowY) &&
      element.scrollHeight > element.clientHeight + 1 &&
      (dy > 0 ? element.scrollTop + element.clientHeight < element.scrollHeight - 1 : element.scrollTop > 0);
    const x =
      dx &&
      /(auto|scroll|overlay)/.test(style.overflowX) &&
      element.scrollWidth > element.clientWidth + 1 &&
      (dx > 0 ? element.scrollLeft + element.clientWidth < element.scrollWidth - 1 : element.scrollLeft > 0);
    return !!(x || y);
  }

  function scroll({ element: n, x, y, scale, dx, dy }) {
    let start;
    if (n != null) {
      start = elementOf(n);
      if (!start) throw gone(n);
    } else if (x != null) {
      start = deepElementFromPoint(x * (scale || 1), y * (scale || 1));
    } else {
      // Apps often scroll a panel, not the page: start from the middle of the screen.
      start = deepElementFromPoint(innerWidth / 2, innerHeight / 2);
    }
    const page = document.scrollingElement || document.documentElement;
    const probeY = dx == null && dy == null ? 1 : dy || 0;
    let box = null;
    for (let current = start; current && current !== document.body && current !== document.documentElement; current = parentOf(current)) {
      if (canScroll(current, dx || 0, probeY)) {
        box = current;
        break;
      }
    }
    if (!box) box = page;
    const isPage = box === page;
    if (dx == null && dy == null) dy = Math.round((isPage ? innerHeight : box.clientHeight) * 0.8);
    const before = { x: Math.round(isPage ? scrollX : box.scrollLeft), y: Math.round(isPage ? scrollY : box.scrollTop) };
    if (isPage) window.scrollBy({ left: dx || 0, top: dy || 0, behavior: "instant" });
    else box.scrollBy({ left: dx || 0, top: dy || 0, behavior: "instant" });
    const after = { x: Math.round(isPage ? scrollX : box.scrollLeft), y: Math.round(isPage ? scrollY : box.scrollTop) };
    return {
      what: isPage ? "the page" : shortDescription(box),
      moved: before.x !== after.x || before.y !== after.y,
      before,
      after,
      max_y: Math.max(0, Math.round(box.scrollHeight - (isPage ? innerHeight : box.clientHeight))),
    };
  }

  // ---------- waiting ----------

  function hasPageText(needle) {
    if (clean(document.body?.innerText).includes(needle)) return true;
    // innerText misses control names. Match the same names as outline, without
    // searching field values, element numbers or synthetic state descriptions.
    const roots = [document.documentElement];
    let count = 0;
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (++count > MAX_NODES) return false;
        if (node.matches("input, textarea, select, [role], [contenteditable], [aria-label], [aria-labelledby], [title]") &&
            roleOf(node) && nameOf(node).includes(needle) && isShown(node)) return true;
        const shadow = shadowOf(node);
        if (!shadow) continue;
        roots.push(shadow);
        for (const child of shadow.children) {
          if (child.checkVisibility({ checkVisibilityCSS: true }) && clean(child.innerText).includes(needle)) return true;
        }
      }
    }
    return false;
  }

  function check({ condition, value, element: n, selector }) {
    if (condition === "text_appears" || condition === "text_disappears") {
      const present = hasPageText(clean(value));
      return { met: condition === "text_appears" ? present : !present };
    }
    let element = null;
    if (n != null) {
      element = elementOf(n);
    } else {
      try {
        element = document.querySelector(selector);
      } catch (_) {
        throw new PageError("INVALID_ARGUMENT", `selector is not a valid CSS selector: ${selector}`);
      }
    }
    const shown = !!element && isShown(element);
    if (condition === "element_visible") return { met: shown };
    if (condition === "element_hidden") return { met: !shown };
    if (condition === "element_enabled") return { met: shown && !isDisabled(element) };
    throw new PageError("INVALID_ARGUMENT", `Unknown condition ${condition}.`);
  }

  function resolveSelector({ selector }) {
    let matches;
    try {
      matches = document.querySelectorAll(selector);
    } catch {
      throw new PageError("INVALID_ARGUMENT", `Invalid CSS selector: ${selector}`);
    }
    if (matches.length !== 1) {
      throw new PageError("SELECTOR_NOT_FOUND", `Expected one match for ${selector}, found ${matches.length}.`, "Inspect and use an element number.");
    }
    return numberOf(matches[0]);
  }

  const OPERATIONS = { outline, point, dragPoints, prepareTyping, valueOf, focusElement, selectOption, scroll, check, watch, stopWatching, resolveSelector };

  globalThis.__webcodingAgent = {
    run(operation, args, expected) {
      try {
        if (expected && (expected.documentKey !== documentKey || expected.url !== location.href)) {
          throw new PageError("PAGE_CHANGED", "The document or URL changed. Inspect the new page before continuing.");
        }
        const handler = OPERATIONS[operation];
        if (!handler) throw new PageError("PAGE_ERROR", `Unknown page operation ${operation}.`);
        return { ok: true, value: handler(args || {}) };
      } catch (error) {
        return {
          ok: false,
          error: error.code || "PAGE_ERROR",
          message: String((error && error.message) || error).slice(0, 2000),
          recovery: error.recovery,
          details: error.details,
        };
      }
    },
  };
})();
