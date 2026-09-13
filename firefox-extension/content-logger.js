/**
 * DevTools MCP Logger (Firefox) — console / error capture
 * Mirrors Chromium CDP Runtime.consoleAPICalled / ExceptionThrown via page hooks.
 */
(() => {
  if (window.__devtoolsMcpLoggerInstalled) return;
  window.__devtoolsMcpLoggerInstalled = true;

  const api = typeof browser !== "undefined" ? browser : chrome;
  let contextLost = false;

  const serialize = (arg) => {
    try {
      if (typeof arg === "string") return arg;
      if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
      return JSON.stringify(arg);
    } catch {
      try {
        return String(arg);
      } catch {
        return "[unserializable]";
      }
    }
  };

  const send = (payload) => {
    if (contextLost) return;
    try {
      api.runtime.sendMessage(
        {
          type: "devtools-mcp-log",
          url: location.href,
          ...payload,
        },
        () => {
          const err = api.runtime.lastError;
          if (!err) return;
          const msg = err.message || "";
          if (msg.includes("Extension context invalidated") || msg.includes("message port closed")) {
            contextLost = true;
          }
        }
      );
    } catch {
      contextLost = true;
    }
  };

  const wrap = (level) => {
    const original = console[level] ? console[level].bind(console) : null;
    console[level] = (...args) => {
      try {
        send({
          level,
          text: args.map(serialize).join(" ").slice(0, 4000),
        });
      } catch {
        // ignore
      }
      if (original) return original(...args);
    };
  };

  ["log", "info", "warn", "error", "debug"].forEach(wrap);

  window.addEventListener("error", (e) => {
    send({
      level: "exception",
      text: e.message || "Uncaught error",
      stack: e.error?.stack || "",
    });
  });

  window.addEventListener("unhandledrejection", (e) => {
    const reason = e.reason;
    send({
      level: "exception",
      text:
        reason instanceof Error
          ? `${reason.name}: ${reason.message}`
          : `Unhandled rejection: ${serialize(reason)}`,
      stack: reason?.stack || "",
    });
  });
})();
