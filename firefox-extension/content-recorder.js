/* DevTools MCP Logger — page action recorder (TeachAnAgent-compatible)
 *
 * Captures DOM events (clicks, inputs, navigation, scroll, form submit,
 * key modifiers) and sends them to the background service worker.
 */

(() => {
  if (window.__devtoolsMcpActionRecorderInstalled) return;
  window.__devtoolsMcpActionRecorderInstalled = true;
  const chrome = typeof browser !== "undefined" ? browser : globalThis.chrome;

  const truncate = (s, max = 200) => {
    if (typeof s !== "string") return s;
    return s.length <= max ? s : s.slice(0, max) + "…";
  };

  const isSensitive = (el) => {
    if (!el) return false;
    const tag = (el.tagName || "").toLowerCase();
    if (tag !== "input") return false;
    const type = (el.getAttribute("type") || "").toLowerCase();
    return ["password", "email", "tel", "credit-card"].includes(type);
  };

  const cssEsc = (v) => String(v).replace(/([ #;?%&,.+*~\\:'"!^$[\]()=>|/])/g, "\\$1");

  const buildSelector = (el) => {
    try {
      if (!el || el.nodeType !== 1) return null;
      if (el.id) return "#" + cssEsc(el.id);

      const parts = [];
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const tag = (cur.tagName || "").toLowerCase();
        if (!tag) break;

        let part = tag;
        if (cur.classList && cur.classList.length) {
          part += Array.from(cur.classList)
            .slice(0, 3)
            .map((c) => "." + cssEsc(c))
            .join("");
        }

        const parent = cur.parentElement;
        if (parent) {
          const siblings = Array.from(parent.children).filter(
            (c) => (c.tagName || "").toLowerCase() === tag
          );
          if (siblings.length > 1) {
            part += ":nth-of-type(" + (siblings.indexOf(cur) + 1) + ")";
          }
        }

        parts.unshift(part);
        if (parts.length >= 5) break;
        if (tag === "html" || tag === "body") break;
        cur = parent;
      }
      return parts.join(" > ");
    } catch {
      return null;
    }
  };

  const elMeta = (el) => {
    if (!el || el.nodeType !== 1) return null;
    const tag = (el.tagName || "").toLowerCase();
    return {
      tag,
      id: el.id || undefined,
      role: el.getAttribute("role") || undefined,
      name: el.getAttribute("name") || undefined,
      type: el.getAttribute("type") || undefined,
      ariaLabel: el.getAttribute("aria-label") || undefined,
      href: tag === "a" ? el.getAttribute("href") || undefined : undefined,
      text: truncate((el.innerText || el.textContent || "").trim(), 160) || undefined,
      placeholder: el.getAttribute("placeholder") || undefined,
      selector: buildSelector(el),
    };
  };

  let contextLost = false;
  let recordingActive = true;
  let recordingPaused = false;

  const send = (event) => {
    if (contextLost || !recordingActive || recordingPaused) return;
    try {
      chrome.runtime.sendMessage(
        {
          type: "devtools-mcp-action",
          event,
        },
        () => {
          if (chrome.runtime.lastError) {
            const msg = chrome.runtime.lastError.message || "";
            if (
              msg.includes("Extension context invalidated") ||
              msg.includes("message port closed")
            ) {
              contextLost = true;
              hideIndicator();
            }
          }
        }
      );
    } catch {
      contextLost = true;
      hideIndicator();
    }
  };

  send({ type: "page_load", url: location.href, title: document.title });

  document.addEventListener(
    "click",
    (e) => {
      const meta = elMeta(e.target);
      send({
        type: "click",
        url: location.href,
        x: e.clientX,
        y: e.clientY,
        button: e.button,
        meta,
      });
    },
    true
  );

  const inputHandler = (e) => {
    const t = e.target;
    if (!t || t.nodeType !== 1) return;
    const tag = (t.tagName || "").toLowerCase();

    let value;
    if (isSensitive(t)) {
      value = "***";
    } else if (tag === "input" || tag === "textarea" || tag === "select") {
      value = truncate(String(t.value ?? ""), 200);
    } else if (t.isContentEditable) {
      value = truncate(String(t.innerText ?? ""), 200);
    }

    send({
      type: "input",
      url: location.href,
      inputEvent: e.type,
      value,
      meta: elMeta(t),
    });
  };

  document.addEventListener("input", inputHandler, true);
  document.addEventListener("change", inputHandler, true);

  document.addEventListener(
    "submit",
    (e) => {
      send({
        type: "form_submit",
        url: location.href,
        meta: elMeta(e.target),
        action: e.target.action || undefined,
        method: e.target.method || undefined,
      });
    },
    true
  );

  let scrollTimer = null;
  window.addEventListener(
    "scroll",
    () => {
      if (scrollTimer) return;
      scrollTimer = setTimeout(() => {
        scrollTimer = null;
        send({
          type: "scroll",
          url: location.href,
          scrollX: Math.round(window.scrollX),
          scrollY: Math.round(window.scrollY),
        });
      }, 500);
    },
    { passive: true }
  );

  document.addEventListener(
    "keydown",
    (e) => {
      if (
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        e.key === "Enter" ||
        e.key === "Tab" ||
        e.key === "Escape"
      ) {
        send({
          type: "keydown",
          url: location.href,
          key: e.key,
          code: e.code,
          ctrl: e.ctrlKey,
          meta: e.metaKey,
          alt: e.altKey,
          shift: e.shiftKey,
          meta_el: elMeta(e.target),
        });
      }
    },
    true
  );

  const notifyRoute = (kind) => {
    send({ type: "navigation", kind, url: location.href, title: document.title });
  };

  try {
    const origPush = history.pushState;
    const origReplace = history.replaceState;
    history.pushState = function () {
      const ret = origPush.apply(this, arguments);
      notifyRoute("pushState");
      return ret;
    };
    history.replaceState = function () {
      const ret = origReplace.apply(this, arguments);
      notifyRoute("replaceState");
      return ret;
    };
  } catch {
    // ignore
  }

  window.addEventListener("popstate", () => notifyRoute("popstate"));
  window.addEventListener("hashchange", () => notifyRoute("hashchange"));

  window.addEventListener("beforeunload", () => {
    send({ type: "page_unload", url: location.href });
  });

  let indicator = null;

  function showIndicator() {
    if (indicator) return;
    indicator = document.createElement("div");
    indicator.id = "devtools-mcp-action-indicator";
    indicator.innerHTML = "🔴 <span>Recording actions…</span>";
    Object.assign(indicator.style, {
      position: "fixed",
      top: "10px",
      left: "50%",
      transform: "translateX(-50%)",
      zIndex: "2147483647",
      fontFamily: "system-ui, -apple-system, sans-serif",
      fontSize: "12px",
      fontWeight: "700",
      padding: "6px 14px",
      borderRadius: "999px",
      background: "rgba(239,68,68,0.92)",
      color: "#fff",
      boxShadow: "0 4px 14px rgba(0,0,0,0.3)",
      pointerEvents: "none",
      userSelect: "none",
      letterSpacing: ".3px",
      display: "flex",
      alignItems: "center",
      gap: "6px",
      animation: "devtools-mcp-pulse 1.5s ease-in-out infinite",
    });

    const style = document.createElement("style");
    style.textContent = `
      @keyframes devtools-mcp-pulse {
        0%, 100% { opacity: 0.92; }
        50% { opacity: 0.6; }
      }
    `;
    document.documentElement.appendChild(style);
    document.documentElement.appendChild(indicator);
  }

  function hideIndicator() {
    if (indicator) {
      indicator.remove();
      indicator = null;
    }
  }

  function updateIndicator(state, paused) {
    recordingActive = state === "recording" || state === "paused";
    recordingPaused = !!paused || state === "paused";
    if (state === "recording" && !recordingPaused) {
      showIndicator();
      if (indicator) {
        indicator.innerHTML = "🔴 <span>Recording actions…</span>";
        indicator.style.background = "rgba(239,68,68,0.92)";
        indicator.style.animation = "devtools-mcp-pulse 1.5s ease-in-out infinite";
      }
    } else if (state === "paused" || recordingPaused) {
      showIndicator();
      if (indicator) {
        indicator.innerHTML = "⏸️ <span>Actions paused</span>";
        indicator.style.background = "rgba(245,158,11,0.92)";
        indicator.style.animation = "none";
      }
    } else {
      hideIndicator();
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === "devtools-mcp-state") {
      updateIndicator(msg.state, msg.paused);
    }
  });

  try {
    chrome.runtime.sendMessage({ type: "devtools-mcp-get-state" }, (res) => {
      if (chrome.runtime.lastError) return;
      if (res && res.state) updateIndicator(res.state, res.paused);
    });
  } catch {
    // ignore
  }
})();
