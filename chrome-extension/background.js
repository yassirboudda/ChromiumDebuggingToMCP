/**
 * DevTools MCP Logger - Background Service Worker
 *
 * Attaches to Chrome DevTools Protocol via chrome.debugger API,
 * captures page events (including HAR-ready network traffic),
 * and sends them to the MCP server's HTTP endpoint.
 */

const MCP_SERVER_URL = "http://127.0.0.1:9223";
const FLUSH_INTERVAL_MS = 1000;
const MAX_BATCH_SIZE = 50;
const MAX_HAR_ENTRIES = 2000;
const MAX_BODY_BYTES = 256 * 1024; // 256KB per response body in HAR
const EXTENSION_VERSION = "1.2.0";

/** @type {Map<number, object>} */
const activeSessions = new Map();
/** Keep last HAR after stop so users can still export */
const lastHarByTab = new Map();

function updateBadge(tabId, isActive) {
  if (isActive) {
    chrome.action.setBadgeText({ text: "REC", tabId });
    chrome.action.setBadgeBackgroundColor({ color: "#e53935", tabId });
  } else {
    chrome.action.setBadgeText({ text: "", tabId });
  }
}

async function sendToMcpServer(path, method, body) {
  try {
    const resp = await fetch(`${MCP_SERVER_URL}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    return await resp.json();
  } catch (err) {
    console.error("[DevTools MCP Logger] Failed to send to MCP server:", err.message);
    return null;
  }
}

async function flushEvents(tabId) {
  const session = activeSessions.get(tabId);
  if (!session || session.eventBuffer.length === 0) return;

  const events = session.eventBuffer.splice(0, MAX_BATCH_SIZE);
  await sendToMcpServer("/events", "POST", {
    tabId: String(tabId),
    events,
  });
}

function startFlushTimer(tabId) {
  const session = activeSessions.get(tabId);
  if (!session) return;
  session.flushTimer = setInterval(() => flushEvents(tabId), FLUSH_INTERVAL_MS);
}

function stopFlushTimer(tabId) {
  const session = activeSessions.get(tabId);
  if (session?.flushTimer) {
    clearInterval(session.flushTimer);
    session.flushTimer = null;
  }
}

function recordEvent(tabId, category, type, data) {
  const session = activeSessions.get(tabId);
  if (!session) return;

  const event = {
    timestamp: new Date().toISOString(),
    type,
    category,
    data,
  };

  session.eventBuffer.push(event);

  if (!session.journal) session.journal = [];
  session.journal.push(event);

  if (session.journal.length > 5000) {
    session.journal = session.journal.slice(-4000);
  }
}

// ─── HAR helpers ───────────────────────────────────────────────────────────────

function headersToArray(headers) {
  if (!headers) return [];
  if (Array.isArray(headers)) {
    return headers.map((h) => ({ name: h.name, value: String(h.value ?? "") }));
  }
  return Object.entries(headers).map(([name, value]) => ({
    name,
    value: String(value ?? ""),
  }));
}

function parseQueryString(url) {
  try {
    const u = new URL(url);
    return [...u.searchParams.entries()].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

function ensureHarEntry(session, requestId) {
  if (!session.harPending.has(requestId)) {
    session.harPending.set(requestId, {
      requestId,
      startedDateTime: new Date().toISOString(),
      wallTimeMs: Date.now(),
      monotime: null,
      time: 0,
      request: {
        method: "GET",
        url: "",
        httpVersion: "HTTP/1.1",
        cookies: [],
        headers: [],
        queryString: [],
        headersSize: -1,
        bodySize: -1,
      },
      response: {
        status: 0,
        statusText: "",
        httpVersion: "HTTP/1.1",
        cookies: [],
        headers: [],
        content: { size: 0, mimeType: "", text: undefined, encoding: undefined },
        redirectURL: "",
        headersSize: -1,
        bodySize: -1,
        _error: undefined,
      },
      cache: {},
      timings: {
        blocked: -1,
        dns: -1,
        connect: -1,
        ssl: -1,
        send: 0,
        wait: 0,
        receive: 0,
      },
      serverIPAddress: undefined,
      connection: undefined,
      pageref: "page_1",
      _resourceType: undefined,
      _finished: false,
    });
  }
  return session.harPending.get(requestId);
}

function applyTimings(entry, timing) {
  if (!timing) return;
  const safe = (v) => (typeof v === "number" && v >= 0 ? v : -1);
  entry.timings = {
    blocked: safe(timing.blocked),
    dns: safe(timing.dnsStart >= 0 && timing.dnsEnd >= 0 ? timing.dnsEnd - timing.dnsStart : -1),
    connect:
      timing.connectStart >= 0 && timing.connectEnd >= 0
        ? timing.connectEnd - timing.connectStart
        : -1,
    ssl:
      timing.sslStart >= 0 && timing.sslEnd >= 0 ? timing.sslEnd - timing.sslStart : -1,
    send: safe(timing.sendEnd - timing.sendStart),
    wait:
      timing.sendEnd >= 0 && timing.receiveHeadersStart >= 0
        ? timing.receiveHeadersStart - timing.sendEnd
        : -1,
    receive:
      timing.receiveHeadersEnd >= 0 && timing.receiveHeadersStart >= 0
        ? timing.receiveHeadersEnd - timing.receiveHeadersStart
        : -1,
  };
}

function finalizeHarEntry(session, requestId) {
  const entry = session.harPending.get(requestId);
  if (!entry || entry._finished) return;
  entry._finished = true;

  if (entry.monotime != null && entry._endMonotime != null) {
    entry.time = Math.max(0, (entry._endMonotime - entry.monotime) * 1000);
  }

  const harEntry = {
    startedDateTime: entry.startedDateTime,
    time: entry.time || 0,
    request: entry.request,
    response: {
      status: entry.response.status,
      statusText: entry.response.statusText,
      httpVersion: entry.response.httpVersion,
      cookies: entry.response.cookies,
      headers: entry.response.headers,
      content: entry.response.content,
      redirectURL: entry.response.redirectURL || "",
      headersSize: entry.response.headersSize,
      bodySize: entry.response.bodySize,
    },
    cache: entry.cache,
    timings: entry.timings,
    pageref: entry.pageref,
  };
  if (entry.serverIPAddress) harEntry.serverIPAddress = entry.serverIPAddress;
  if (entry.connection) harEntry.connection = entry.connection;
  if (entry._resourceType) harEntry._resourceType = entry._resourceType;
  if (entry.response._error) harEntry.response._error = entry.response._error;

  session.harEntries.push(harEntry);
  session.harPending.delete(requestId);

  if (session.harEntries.length > MAX_HAR_ENTRIES) {
    session.harEntries = session.harEntries.slice(-MAX_HAR_ENTRIES);
  }
}

async function maybeFetchBody(tabId, requestId, entry) {
  try {
    const result = await chrome.debugger.sendCommand(
      { tabId },
      "Network.getResponseBody",
      { requestId }
    );
    if (!result) return;
    let text = result.body || "";
    const encoding = result.base64Encoded ? "base64" : undefined;
    // Cap stored body size
    const byteLen = encoding === "base64"
      ? Math.floor((text.length * 3) / 4)
      : new TextEncoder().encode(text).length;
    if (byteLen > MAX_BODY_BYTES) {
      text = text.slice(0, encoding === "base64" ? Math.floor((MAX_BODY_BYTES * 4) / 3) : MAX_BODY_BYTES);
      entry.response.content.comment = `truncated to ${MAX_BODY_BYTES} bytes`;
    }
    entry.response.content.text = text;
    if (encoding) entry.response.content.encoding = encoding;
    if (!entry.response.content.size) entry.response.content.size = byteLen;
  } catch {
    // Bodies unavailable for redirects, opaque, or already discarded responses
  }
}

function buildHar(tabId) {
  const session = activeSessions.get(tabId);
  if (!session) {
    return lastHarByTab.get(tabId) || {
      log: {
        version: "1.2",
        creator: { name: "DevTools MCP Logger", version: EXTENSION_VERSION },
        pages: [],
        entries: [],
      },
    };
  }

  const pending = [...session.harPending.values()]
    .filter((e) => e.request.url)
    .map((e) => ({
      startedDateTime: e.startedDateTime,
      time: e.time || 0,
      request: e.request,
      response: {
        status: e.response.status || 0,
        statusText: e.response.statusText || "",
        httpVersion: e.response.httpVersion,
        cookies: e.response.cookies,
        headers: e.response.headers,
        content: e.response.content,
        redirectURL: e.response.redirectURL || "",
        headersSize: e.response.headersSize,
        bodySize: e.response.bodySize,
      },
      cache: {},
      timings: e.timings,
      pageref: "page_1",
      _resourceType: e._resourceType,
    }));

  const entries = [...session.harEntries, ...pending];
  const pageUrl = session.pageUrl || "";
  const pageTitle = session.pageTitle || "DevTools MCP Logger capture";

  return {
    log: {
      version: "1.2",
      creator: {
        name: "DevTools MCP Logger",
        version: EXTENSION_VERSION,
      },
      pages: [
        {
          startedDateTime: session.startedAt || new Date().toISOString(),
          id: "page_1",
          title: pageTitle,
          pageTimings: {
            onContentLoad: -1,
            onLoad: -1,
          },
          _url: pageUrl,
        },
      ],
      entries,
    },
  };
}

// ─── Chrome Debugger Event Handler ─────────────────────────────────────────────

function onDebuggerEvent(source, method, params) {
  const tabId = source.tabId;
  const session = activeSessions.get(tabId);
  if (!session) return;

  if (method === "Network.requestWillBeSent") {
    const entry = ensureHarEntry(session, params.requestId);
    const req = params.request || {};
    // Redirect / reuse: keep first wall time, update request
    if (!entry.request.url) {
      entry.startedDateTime = new Date(
        params.wallTime ? params.wallTime * 1000 : Date.now()
      ).toISOString();
      entry.wallTimeMs = params.wallTime ? params.wallTime * 1000 : Date.now();
      entry.monotime = params.timestamp;
    }
    entry.request.method = req.method || "GET";
    entry.request.url = req.url || "";
    entry.request.headers = headersToArray(req.headers);
    entry.request.queryString = parseQueryString(req.url || "");
    entry.request.httpVersion = "HTTP/1.1";
    entry._resourceType = params.type;
    if (req.postData) {
      entry.request.postData = {
        mimeType: req.headers?.["Content-Type"] || req.headers?.["content-type"] || "application/octet-stream",
        text: req.postData,
      };
      entry.request.bodySize = new TextEncoder().encode(req.postData).length;
    }
    if (params.redirectResponse) {
      // Previous hop already got a response; treat as separate completed entry snapshot
    }

    recordEvent(tabId, "network", "request", {
      requestId: params.requestId,
      url: req.url,
      method: req.method,
      headers: req.headers,
      type: params.type,
      initiator: params.initiator,
      timestamp: params.timestamp,
    });
  } else if (method === "Network.responseReceived") {
    const entry = ensureHarEntry(session, params.requestId);
    const res = params.response || {};
    entry.response.status = res.status || 0;
    entry.response.statusText = res.statusText || "";
    entry.response.headers = headersToArray(res.headers);
    entry.response.httpVersion = res.protocol || "HTTP/1.1";
    entry.response.redirectURL = res.headers?.location || res.headers?.Location || "";
    entry.response.content.mimeType = res.mimeType || "";
    entry.serverIPAddress = res.remoteIPAddress;
    if (res.connectionId != null) entry.connection = String(res.connectionId);
    applyTimings(entry, res.timing);
    entry._resourceType = params.type || entry._resourceType;

    recordEvent(tabId, "network", "response", {
      requestId: params.requestId,
      url: res.url,
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
      mimeType: res.mimeType,
      timing: res.timing,
    });
  } else if (method === "Network.loadingFinished") {
    const entry = session.harPending.get(params.requestId);
    if (entry) {
      entry._endMonotime = params.timestamp;
      entry.response.bodySize =
        typeof params.encodedDataLength === "number" ? params.encodedDataLength : -1;
      if (entry.response.content.size === 0 && params.encodedDataLength) {
        entry.response.content.size = params.encodedDataLength;
      }
      // Fetch body asynchronously then finalize
      maybeFetchBody(tabId, params.requestId, entry).finally(() => {
        finalizeHarEntry(session, params.requestId);
      });
    }
  } else if (method === "Network.loadingFailed") {
    const entry = ensureHarEntry(session, params.requestId);
    entry._endMonotime = params.timestamp;
    entry.response._error = params.errorText;
    if (!entry.response.status) {
      entry.response.status = 0;
      entry.response.statusText = params.errorText || "failed";
    }
    finalizeHarEntry(session, params.requestId);

    recordEvent(tabId, "network", "loading_failed", {
      requestId: params.requestId,
      errorText: params.errorText,
      canceled: params.canceled,
      type: params.type,
    });
    recordEvent(tabId, "error", "network_error", {
      requestId: params.requestId,
      errorText: params.errorText,
    });
  }

  // Console events
  else if (method === "Runtime.consoleAPICalled") {
    const args = (params.args || []).map((arg) => {
      if (arg.type === "string") return arg.value;
      if (arg.type === "number") return arg.value;
      if (arg.type === "boolean") return arg.value;
      if (arg.type === "undefined") return "undefined";
      if (arg.type === "object" && arg.preview) {
        return JSON.stringify(simplifyPreview(arg.preview));
      }
      if (arg.description) return arg.description;
      return `[${arg.type}]`;
    });

    recordEvent(tabId, "console", params.type, {
      level: params.type,
      args,
      text: args.join(" "),
      stackTrace: params.stackTrace
        ? params.stackTrace.callFrames?.map((f) => ({
            function: f.functionName,
            url: f.url,
            line: f.lineNumber,
            column: f.columnNumber,
          }))
        : undefined,
    });

    if (params.type === "error") {
      recordEvent(tabId, "error", "console_error", {
        text: args.join(" "),
        stackTrace: params.stackTrace?.callFrames,
      });
    }
  }

  else if (method === "Runtime.exceptionThrown") {
    const ex = params.exceptionDetails;
    recordEvent(tabId, "error", "exception", {
      text: ex?.text,
      description: ex?.exception?.description,
      url: ex?.url,
      line: ex?.lineNumber,
      column: ex?.columnNumber,
      stackTrace: ex?.stackTrace?.callFrames?.map((f) => ({
        function: f.functionName,
        url: f.url,
        line: f.lineNumber,
        column: f.columnNumber,
      })),
    });
  }

  else if (method === "Page.loadEventFired") {
    recordEvent(tabId, "performance", "page_load", {
      timestamp: params.timestamp,
    });
  } else if (method === "Page.domContentEventFired") {
    recordEvent(tabId, "performance", "dom_content_loaded", {
      timestamp: params.timestamp,
    });
  } else if (method === "Page.frameNavigated") {
    if (params.frame?.parentId == null && params.frame?.url) {
      session.pageUrl = params.frame.url;
    }
    recordEvent(tabId, "dom", "frame_navigated", {
      url: params.frame?.url,
      securityOrigin: params.frame?.securityOrigin,
      mimeType: params.frame?.mimeType,
    });
  } else if (method === "Page.javascriptDialogOpening") {
    recordEvent(tabId, "dom", "dialog_opening", {
      type: params.type,
      message: params.message,
      url: params.url,
    });
  }

  else if (method === "DOM.documentUpdated") {
    recordEvent(tabId, "dom", "document_updated", {});
  } else if (method === "DOM.childNodeInserted") {
    recordEvent(tabId, "dom", "child_node_inserted", {
      parentNodeId: params.parentNodeId,
      nodeName: params.node?.nodeName,
    });
  } else if (method === "DOM.childNodeRemoved") {
    recordEvent(tabId, "dom", "child_node_removed", {
      parentNodeId: params.parentNodeId,
      nodeId: params.nodeId,
    });
  } else if (method === "DOM.attributeModified") {
    recordEvent(tabId, "dom", "attribute_modified", {
      nodeId: params.nodeId,
      name: params.name,
      value: params.value,
    });
  }

  else if (method === "Debugger.scriptParsed") {
    if (params.url && params.url.length > 0) {
      recordEvent(tabId, "source", "script_parsed", {
        scriptId: params.scriptId,
        url: params.url,
        startLine: params.startLine,
        endLine: params.endLine,
        hash: params.hash,
      });
    }
  }

  else if (method === "Performance.metrics") {
    recordEvent(tabId, "performance", "metrics", {
      metrics: params.metrics,
      title: params.title,
    });
  }

  else if (method === "Log.entryAdded") {
    const entry = params.entry;
    recordEvent(tabId, entry.level === "error" ? "error" : "console", "log_entry", {
      level: entry.level,
      source: entry.source,
      text: entry.text,
      url: entry.url,
      lineNumber: entry.lineNumber,
      timestamp: entry.timestamp,
    });
  }
}

function simplifyPreview(preview) {
  if (!preview) return null;
  if (preview.type === "object") {
    const obj = {};
    if (preview.properties) {
      for (const prop of preview.properties) {
        obj[prop.name] = prop.value || `[${prop.type}]`;
      }
    }
    return obj;
  }
  return preview.description || `[${preview.type}]`;
}

// ─── Attach / Detach ───────────────────────────────────────────────────────────

async function attachToTab(tabId) {
  if (activeSessions.has(tabId)) {
    return { success: false, error: "Already attached to this tab" };
  }

  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (err) {
    return { success: false, error: err.message };
  }

  let pageUrl = "";
  let pageTitle = "";
  try {
    const tab = await chrome.tabs.get(tabId);
    pageUrl = tab.url || "";
    pageTitle = tab.title || "";
  } catch {
    // ignore
  }

  activeSessions.set(tabId, {
    attached: true,
    eventBuffer: [],
    journal: [],
    flushTimer: null,
    harPending: new Map(),
    harEntries: [],
    startedAt: new Date().toISOString(),
    pageUrl,
    pageTitle,
  });

  try {
    await Promise.all([
      chrome.debugger.sendCommand({ tabId }, "Network.enable", {
        maxPostDataSize: MAX_BODY_BYTES,
      }),
      chrome.debugger.sendCommand({ tabId }, "Runtime.enable", {}),
      chrome.debugger.sendCommand({ tabId }, "Page.enable", {}),
      chrome.debugger.sendCommand({ tabId }, "Log.enable", {}),
      chrome.debugger.sendCommand({ tabId }, "DOM.enable", {}),
      chrome.debugger.sendCommand({ tabId }, "Performance.enable", {}),
      chrome.debugger.sendCommand({ tabId }, "Debugger.enable", {}),
    ]);
  } catch (err) {
    console.warn("[DevTools MCP Logger] Some CDP domains failed to enable:", err.message);
  }

  try {
    await sendToMcpServer("/meta", "POST", {
      tabId: String(tabId),
      url: pageUrl,
      title: pageTitle,
    });
  } catch {
    // ignore
  }

  startFlushTimer(tabId);
  updateBadge(tabId, true);

  recordEvent(tabId, "console", "info", {
    text: "DevTools MCP Logger activated - recording activity & HAR network traffic",
    level: "info",
  });

  return { success: true };
}

async function detachFromTab(tabId) {
  const session = activeSessions.get(tabId);
  if (!session) return;

  // Snapshot HAR before tearing down so export still works after stop
  lastHarByTab.set(tabId, buildHar(tabId));

  stopFlushTimer(tabId);
  await flushEvents(tabId);
  await sendToMcpServer(`/session/${tabId}`, "DELETE");

  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Tab might already be closed
  }

  activeSessions.delete(tabId);
  updateBadge(tabId, false);
}

chrome.debugger.onEvent.addListener(onDebuggerEvent);

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId;
  if (activeSessions.has(tabId)) {
    recordEvent(tabId, "console", "info", {
      text: `Debugger detached: ${reason}`,
      level: "info",
    });
    lastHarByTab.set(tabId, buildHar(tabId));
    flushEvents(tabId).then(() => {
      sendToMcpServer(`/session/${tabId}`, "DELETE");
      stopFlushTimer(tabId);
      activeSessions.delete(tabId);
      updateBadge(tabId, false);
    });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (activeSessions.has(tabId)) {
    flushEvents(tabId).then(() => {
      sendToMcpServer(`/session/${tabId}`, "DELETE");
      stopFlushTimer(tabId);
      activeSessions.delete(tabId);
    });
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!activeSessions.has(tabId)) return;
  const session = activeSessions.get(tabId);
  if (changeInfo.url) {
    session.pageUrl = changeInfo.url;
    sendToMcpServer("/meta", "POST", {
      tabId: String(tabId),
      url: changeInfo.url,
      title: changeInfo.title || session.pageTitle || "",
    });
  }
  if (changeInfo.title) session.pageTitle = changeInfo.title;
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === "activate") {
    attachToTab(msg.tabId).then(sendResponse);
    return true;
  }
  if (msg.action === "deactivate") {
    detachFromTab(msg.tabId).then(() => sendResponse({ success: true }));
    return true;
  }
  if (msg.action === "getStatus") {
    const session = activeSessions.get(msg.tabId);
    const har = buildHar(msg.tabId);
    sendResponse({
      active: !!session,
      harCount: har.log.entries.length,
    });
    return false;
  }
  if (msg.action === "getJournal") {
    const session = activeSessions.get(msg.tabId);
    const har = buildHar(msg.tabId);
    sendResponse({
      journal: session?.journal || [],
      active: !!session,
      harCount: har.log.entries.length,
    });
    return false;
  }
  if (msg.action === "getHar") {
    const har = buildHar(msg.tabId);
    sendResponse({
      har,
      entryCount: har.log.entries.length,
      active: activeSessions.has(msg.tabId),
    });
    return false;
  }
  if (msg.action === "clearHar") {
    const session = activeSessions.get(msg.tabId);
    if (session) {
      session.harEntries = [];
      session.harPending.clear();
    }
    lastHarByTab.delete(msg.tabId);
    sendResponse({ success: true });
    return false;
  }
  if (msg.action === "getActiveTabs") {
    sendResponse({ tabs: [...activeSessions.keys()] });
    return false;
  }
  if (msg.action === "checkMcpServer") {
    fetch(`${MCP_SERVER_URL}/health`)
      .then((r) => r.json())
      .then((data) => sendResponse({ connected: true, data }))
      .catch(() => sendResponse({ connected: false }));
    return true;
  }
});
