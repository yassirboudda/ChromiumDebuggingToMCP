/**
 * DevTools MCP Logger — Firefox background
 *
 * Same UX/message API as the Chromium build, but network capture uses
 * WebExtensions webRequest (+ filterResponseData) instead of chrome.debugger CDP.
 */

const api = typeof browser !== "undefined" ? browser : chrome;

const DEFAULT_SETTINGS = {
  mcpEnabled: false,
  mcpUrl: "",
  authType: "none",
  authToken: "",
  authUsername: "",
  authPassword: "",
  authHeaderName: "Authorization",
  authHeaderValue: "",
  hermesEnabled: false,
  hermesUrl: "http://127.0.0.1:16319/devtools-capture",
  hermesHeaderName: "",
  hermesHeaderValue: "",
  openclawEnabled: false,
  openclawUrl: "http://127.0.0.1:18792/devtools-capture",
  openclawHeaderName: "",
  openclawHeaderValue: "",
  filterNoiseTraffic: true,
};

const FLUSH_INTERVAL_MS = 1000;
const MAX_BATCH_SIZE = 50;
const MAX_HAR_ENTRIES = 2000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_ACTIONS = 5000;
const EXTENSION_VERSION = "1.6.0";
const LAST_SESSION_KEY = "lastSession";
const LIVE_STATS_KEY = "liveStats";
const ACTIVE_SESSIONS_KEY = "activeRecordings";

/** @type {Map<number, object>} */
const activeSessions = new Map();
/** Shared capture across all attached tabs until Stop */
let captureRoot = null;
let lastSession = null;
let settingsCache = { ...DEFAULT_SETTINGS };
let webRequestBound = false;
let persistTimer = null;
let statsTimer = null;

const NOISE_PATTERNS = [
  /google-analytics\.com/i,
  /analytics\.google\.com/i,
  /googletagmanager\.com/i,
  /googleadservices\.com/i,
  /googlesyndication\.com/i,
  /doubleclick\.net/i,
  /adservice\.google\./i,
  /pagead2\.googlesyndication/i,
  /facebook\.net/i,
  /facebook\.com\/tr/i,
  /connect\.facebook\.net/i,
  /hotjar\.com/i,
  /clarity\.ms/i,
  /mixpanel\.com/i,
  /segment\.(io|com)/i,
  /amplitude\.com/i,
  /fullstory\.com/i,
  /sentry\.io/i,
  /datadoghq\./i,
  /datadog-rum/i,
  /browser-intake-datadoghq/i,
  /cloudflareinsights\.com/i,
  /scorecardresearch\.com/i,
  /cdn\.cookielaw\.org/i,
  /onetrust\.com/i,
  /\/beacon\//i,
  /\/pixel\./i,
  /\/__utm\.gif/i,
  /\/telemetry\//i,
];

const STATIC_ASSET_RE =
  /\.(?:js|mjs|css|map|woff2?|ttf|eot|png|jpe?g|gif|svg|webp|ico|avif|po\.json)(?:\?|#|$)/i;

const settingsReady = loadSettings().then((s) => {
  settingsCache = s;
  return s;
});

function isNoiseUrl(url) {
  if (!url || typeof url !== "string") return false;
  if (url.startsWith("data:") || url.startsWith("blob:")) return true;
  if (NOISE_PATTERNS.some((re) => re.test(url))) return true;
  try {
    const u = new URL(url);
    if (/apis\.|\/graphql|\/api\//i.test(u.hostname + u.pathname)) return false;
    if (STATIC_ASSET_RE.test(u.pathname)) return true;
  } catch {
    if (STATIC_ASSET_RE.test(url)) return true;
  }
  return false;
}

function shouldSkipNetworkUrl(url) {
  return settingsCache.filterNoiseTraffic !== false && isNoiseUrl(url);
}

function isMcpConfigured(settings = settingsCache) {
  return !!(settings.mcpEnabled && String(settings.mcpUrl || "").trim());
}

function webhookUrl(kind, settings) {
  return String(settings[`${kind}Url`] || "").trim();
}

function isWebhookConfigured(kind, settings = settingsCache) {
  return !!(settings[`${kind}Enabled`] && webhookUrl(kind, settings));
}

function hasAnyLiveOutput(settings = settingsCache) {
  return (
    isMcpConfigured(settings) ||
    isWebhookConfigured("hermes", settings) ||
    isWebhookConfigured("openclaw", settings)
  );
}

function modeWantsNetwork(mode) {
  return mode === "network" || mode === "both";
}

function modeWantsLogs(mode) {
  return mode === "logs" || mode === "both";
}

function isRecordableUrl(url) {
  if (!url || typeof url !== "string") return false;
  return /^(https?:|file:|about:blank)/i.test(url) && !url.startsWith("about:debugging");
}

function isRecordingActive() {
  return activeSessions.size > 0 || !!captureRoot;
}

async function loadSettings() {
  const stored = await api.storage.local.get("settings");
  const merged = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
  if (!merged._userSetMcp) {
    const url = String(merged.mcpUrl || "").trim();
    if (
      !merged.mcpEnabled ||
      !url ||
      url === "http://127.0.0.1:9223" ||
      url === "http://localhost:9223"
    ) {
      merged.mcpEnabled = false;
      if (url === "http://127.0.0.1:9223" || url === "http://localhost:9223") {
        merged.mcpUrl = "";
      }
    }
  }
  if (!String(merged.mcpUrl || "").trim()) merged.mcpEnabled = false;
  if (merged.filterNoiseTraffic === undefined) merged.filterNoiseTraffic = true;
  settingsCache = merged;
  return merged;
}

async function saveSettings(partial) {
  const current = await loadSettings();
  const next = { ...current, ...partial };
  if (partial && ("mcpEnabled" in partial || "mcpUrl" in partial)) next._userSetMcp = true;
  if (!String(next.mcpUrl || "").trim()) next.mcpEnabled = false;
  await api.storage.local.set({ settings: next });
  settingsCache = next;
  return next;
}

function mcpBaseUrl(settings) {
  return String(settings.mcpUrl || "").replace(/\/$/, "");
}

function buildAuthHeaders(settings) {
  const headers = { "Content-Type": "application/json" };
  switch (settings.authType) {
    case "bearer":
      if (settings.authToken) headers.Authorization = `Bearer ${settings.authToken}`;
      break;
    case "basic": {
      const user = settings.authUsername || "";
      const pass = settings.authPassword || "";
      headers.Authorization = `Basic ${btoa(`${user}:${pass}`)}`;
      break;
    }
    case "header":
      if (settings.authHeaderName) {
        headers[settings.authHeaderName] = settings.authHeaderValue || "";
      }
      break;
    default:
      break;
  }
  return headers;
}

function buildWebhookHeaders(kind, settings) {
  const headers = { "Content-Type": "application/json" };
  const headerName = String(settings[`${kind}HeaderName`] || "").trim();
  const headerValue = String(settings[`${kind}HeaderValue`] || "");
  if (headerName && headerValue) headers[headerName] = headerValue;
  return headers;
}

async function sendToMcpServer(path, method, body) {
  try {
    const settings = await loadSettings();
    if (!isMcpConfigured(settings)) return null;
    const resp = await fetch(`${mcpBaseUrl(settings)}${path}`, {
      method,
      headers: buildAuthHeaders(settings),
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await resp.text();
    try {
      return JSON.parse(text);
    } catch {
      return { ok: resp.ok, status: resp.status, body: text };
    }
  } catch (err) {
    console.warn("[DevTools MCP Logger Firefox] MCP send failed:", err.message);
    return null;
  }
}

async function postToWebhook(kind, payload) {
  try {
    const settings = await loadSettings();
    if (!isWebhookConfigured(kind, settings)) return null;
    const resp = await fetch(webhookUrl(kind, settings), {
      method: "POST",
      headers: buildWebhookHeaders(kind, settings),
      body: JSON.stringify({
        source: "DevTools MCP Logger Firefox",
        version: EXTENSION_VERSION,
        target: kind,
        ...payload,
      }),
    });
    const text = await resp.text();
    try {
      return JSON.parse(text);
    } catch {
      return { ok: resp.ok, status: resp.status, body: text };
    }
  } catch (err) {
    console.warn(`[DevTools MCP Logger Firefox] ${kind} webhook failed:`, err.message);
    return null;
  }
}

async function checkMcpServer() {
  const settings = await loadSettings();
  if (!isMcpConfigured(settings)) {
    return { connected: false, disabled: true, configured: false };
  }
  try {
    const url = `${mcpBaseUrl(settings)}/health`;
    const resp = await fetch(url, { method: "GET", headers: buildAuthHeaders(settings) });
    if (!resp.ok) return { connected: false, configured: true, status: resp.status, url };
    let data = null;
    try {
      data = await resp.json();
    } catch {
      data = { status: "ok" };
    }
    return { connected: true, configured: true, data, url };
  } catch (err) {
    return { connected: false, configured: true, error: err.message };
  }
}

function createEmptySession(mode, extras = {}) {
  return {
    attached: true,
    mode: mode || "both",
    paused: false,
    eventBuffer: [],
    journal: [],
    actions: [],
    flushTimer: null,
    harPending: new Map(),
    harEntries: [],
    networkRequestIds: new Set(),
    skippedNoise: new Set(),
    pageCookies: [],
    startedAt: new Date().toISOString(),
    pageUrl: "",
    pageTitle: "",
    ...extras,
  };
}

function getPrimarySession() {
  if (captureRoot) return captureRoot;
  return [...activeSessions.values()][0] || null;
}

function updateBadge(tabId, session) {
  const setText = api.action?.setBadgeText || api.browserAction?.setBadgeText;
  const setColor = api.action?.setBadgeBackgroundColor || api.browserAction?.setBadgeBackgroundColor;
  if (!setText) return;
  if (!session) {
    setText({ text: "", tabId });
    return;
  }
  if (session.paused) {
    setText({ text: "PAUS", tabId });
    if (setColor) setColor({ color: "#f9e2af", tabId });
  } else {
    setText({ text: "REC", tabId });
    if (setColor) setColor({ color: "#e53935", tabId });
  }
}

function schedulePersistActive() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistActiveSessions().catch(() => {});
  }, 4000);
}

function schedulePublishStats(tabId) {
  if (statsTimer) return;
  statsTimer = setTimeout(() => {
    statsTimer = null;
    publishLiveStats(tabId);
  }, 400);
}

function publishLiveStats(tabId) {
  const session = getPrimarySession();
  if (!session) return;
  const journal = session.journal || [];
  const harCount = buildHar().log.entries.length;
  api.storage.local
    .set({
      [LIVE_STATS_KEY]: {
        tabId,
        active: true,
        paused: !!session.paused,
        mode: session.mode,
        harCount,
        networkCount: getNetworkStat(),
        logs: journal.length,
        actions: (session.actions || []).length,
        errors: journal.filter((e) => e.category === "error").length,
        console: journal.filter((e) => e.category === "console").length,
        ts: Date.now(),
      },
    })
    .catch(() => {});
}

async function persistActiveSessions() {
  const session = getPrimarySession();
  if (!session) {
    try {
      await api.storage.session?.remove?.(ACTIVE_SESSIONS_KEY);
    } catch {
      // ignore
    }
    return;
  }
  const payload = {
    mode: session.mode,
    paused: !!session.paused,
    pageUrl: session.pageUrl,
    pageTitle: session.pageTitle,
    startedAt: session.startedAt,
    tabIds: [...activeSessions.keys()],
    harEntries: (session.harEntries || []).slice(-800).map((e) => {
      const c = JSON.parse(JSON.stringify(e));
      if (c.response?.content) {
        delete c.response.content.text;
        delete c.response.content.encoding;
      }
      return c;
    }),
    journal: (session.journal || []).slice(-800),
    actions: (session.actions || []).slice(-800),
    pageCookies: session.pageCookies || [],
  };
  try {
    if (api.storage.session) await api.storage.session.set({ [ACTIVE_SESSIONS_KEY]: payload });
    else await api.storage.local.set({ [ACTIVE_SESSIONS_KEY]: payload });
  } catch {
    // ignore quota
  }
}

function recordEvent(tabId, category, type, data) {
  const session = getPrimarySession();
  if (!session || session.paused) return;
  const event = {
    timestamp: new Date().toISOString(),
    type,
    category,
    data,
    tabId,
  };
  session.eventBuffer.push(event);
  session.journal.push(event);
  if (session.journal.length > 5000) session.journal = session.journal.slice(-4000);
  schedulePersistActive();
  schedulePublishStats(tabId);
}

function recordUserAction(tabId, actionEvent) {
  const session = getPrimarySession();
  if (!session || session.paused) return;
  const event = {
    timestamp: new Date().toISOString(),
    ...actionEvent,
    tabId,
  };
  if (!session.actions) session.actions = [];
  session.actions.push(event);
  if (session.actions.length > MAX_ACTIONS) {
    session.actions = session.actions.slice(-Math.floor(MAX_ACTIONS * 0.8));
  }
  recordEvent(tabId, "action", actionEvent?.type || "action", actionEvent || {});
}

async function flushEvents(tabId) {
  const session = getPrimarySession();
  if (!session || session.eventBuffer.length === 0) return;
  if (!hasAnyLiveOutput()) {
    session.eventBuffer.length = 0;
    return;
  }
  const events = session.eventBuffer.splice(0, MAX_BATCH_SIZE);
  const meta = {
    kind: "events",
    tabId: String(tabId || [...activeSessions.keys()][0] || ""),
    pageUrl: session.pageUrl || "",
    pageTitle: session.pageTitle || "",
    mode: session.mode,
    events,
  };
  await Promise.allSettled([
    sendToMcpServer("/events", "POST", {
      tabId: meta.tabId,
      events,
    }),
    postToWebhook("hermes", meta),
    postToWebhook("openclaw", meta),
  ]);
}

function startFlushTimer() {
  const session = getPrimarySession();
  if (!session || session.flushTimer) return;
  session.flushTimer = setInterval(() => flushEvents(), FLUSH_INTERVAL_MS);
}

function stopFlushTimer() {
  const session = getPrimarySession();
  if (session?.flushTimer) {
    clearInterval(session.flushTimer);
    session.flushTimer = null;
  }
}

function headersObjectToArray(headers) {
  if (!headers) return [];
  if (Array.isArray(headers)) {
    return headers.map((h) => ({ name: h.name, value: String(h.value ?? "") }));
  }
  return Object.entries(headers).map(([name, value]) => ({
    name,
    value: Array.isArray(value) ? value.join("\n") : String(value ?? ""),
  }));
}

function cookiesFromCookieHeader(headersArr) {
  const raw = (headersArr || []).find((h) => h.name.toLowerCase() === "cookie")?.value || "";
  if (!raw) return [];
  return raw
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf("=");
      return i === -1
        ? { name: pair, value: "" }
        : { name: pair.slice(0, i), value: pair.slice(i + 1) };
    });
}

function cookiesFromSetCookie(headersArr) {
  return (headersArr || [])
    .filter((h) => h.name.toLowerCase() === "set-cookie")
    .map((h) => {
      const part = String(h.value || "").split(";")[0];
      const i = part.indexOf("=");
      return i === -1
        ? { name: part, value: "" }
        : { name: part.slice(0, i), value: part.slice(i + 1) };
    });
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
      _requestId: requestId,
      startedDateTime: new Date().toISOString(),
      time: 0,
      request: {
        method: "GET",
        url: "",
        httpVersion: "HTTP/1.1",
        cookies: [],
        headers: [],
        queryString: [],
        headersSize: -1,
        bodySize: 0,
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
      },
      cache: {},
      timings: {
        blocked: -1,
        dns: -1,
        connect: -1,
        send: 0,
        wait: 0,
        receive: 0,
        ssl: -1,
      },
      _finished: false,
      _startMs: Date.now(),
    });
  }
  return session.harPending.get(requestId);
}

function finalizeHarEntry(session, requestId) {
  const entry = session.harPending.get(requestId);
  if (!entry || entry._finished || !entry.request?.url) return;
  entry._finished = true;
  entry.time = Math.max(0, Date.now() - (entry._startMs || Date.now()));
  entry.timings.wait = entry.time;
  if (!entry.request.cookies?.length) {
    entry.request.cookies = cookiesFromCookieHeader(entry.request.headers);
  }
  if (!entry.response.cookies?.length) {
    entry.response.cookies = cookiesFromSetCookie(entry.response.headers);
  }
  session.harEntries.push(entry);
  session.harPending.delete(requestId);
  if (session.harEntries.length > MAX_HAR_ENTRIES) {
    session.harEntries = session.harEntries.slice(-MAX_HAR_ENTRIES);
  }
}

function captureResponseBody(details, entry) {
  if (!api.webRequest?.filterResponseData || !details.requestId) return;
  try {
    const filter = api.webRequest.filterResponseData(details.requestId);
    const chunks = [];
    let total = 0;
    filter.ondata = (event) => {
      const data = event.data;
      if (total < MAX_BODY_BYTES) {
        const remain = MAX_BODY_BYTES - total;
        chunks.push(data.byteLength > remain ? data.slice(0, remain) : data);
        total += Math.min(data.byteLength, remain);
      }
      filter.write(data);
    };
    filter.onstop = () => {
      try {
        const blob = new Blob(chunks);
        const reader = new FileReader();
        reader.onload = () => {
          const text = String(reader.result || "");
          entry.response.content.text = text;
          entry.response.content.size = total;
          if (total >= MAX_BODY_BYTES) {
            entry.response.content.comment = `truncated to ${MAX_BODY_BYTES} bytes`;
          }
        };
        reader.readAsText(blob);
      } catch {
        // ignore
      }
      filter.disconnect();
    };
    filter.onerror = () => {
      try {
        filter.disconnect();
      } catch {
        // ignore
      }
    };
  } catch {
    // filterResponseData not available for this request
  }
}

function bindWebRequestListeners() {
  if (webRequestBound || !api.webRequest) return;
  webRequestBound = true;
  const urls = ["<all_urls>"];

  api.webRequest.onBeforeRequest.addListener(
    (details) => {
      const session = getPrimarySession();
      if (!session || session.paused || !modeWantsNetwork(session.mode)) return;
      if (details.tabId < 0 && !activeSessions.size) return;
      if (shouldSkipNetworkUrl(details.url)) {
        session.skippedNoise.add(details.requestId);
        return;
      }
      const entry = ensureHarEntry(session, details.requestId);
      entry.request.method = details.method || "GET";
      entry.request.url = details.url || "";
      entry.request.queryString = parseQueryString(details.url || "");
      entry._startMs = details.timeStamp || Date.now();
      entry.startedDateTime = new Date(entry._startMs).toISOString();
      if (details.requestBody) {
        if (details.requestBody.raw?.length) {
          try {
            const parts = details.requestBody.raw
              .map((p) => (p.bytes ? new TextDecoder().decode(p.bytes) : ""))
              .join("");
            entry.request.postData = {
              mimeType: "application/octet-stream",
              text: parts.slice(0, MAX_BODY_BYTES),
            };
            entry.request.bodySize = parts.length;
          } catch {
            // ignore
          }
        } else if (details.requestBody.formData) {
          const text = new URLSearchParams(
            Object.entries(details.requestBody.formData).flatMap(([k, vals]) =>
              (vals || []).map((v) => [k, v])
            )
          ).toString();
          entry.request.postData = {
            mimeType: "application/x-www-form-urlencoded",
            text,
          };
          entry.request.bodySize = text.length;
        }
      }
      session.networkRequestIds.add(details.requestId);
      schedulePublishStats(details.tabId);
    },
    { urls },
    ["requestBody"]
  );

  api.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      const session = getPrimarySession();
      if (!session || session.paused || session.skippedNoise.has(details.requestId)) return;
      if (!modeWantsNetwork(session.mode)) return;
      const entry = session.harPending.get(details.requestId);
      if (!entry) return;
      entry.request.headers = headersObjectToArray(details.requestHeaders);
      entry.request.cookies = cookiesFromCookieHeader(entry.request.headers);
      const ct = entry.request.headers.find((h) => h.name.toLowerCase() === "content-type");
      if (ct && entry.request.postData) entry.request.postData.mimeType = ct.value;
      recordEvent(details.tabId, "network", "request", {
        method: entry.request.method,
        url: entry.request.url,
        headers: entry.request.headers,
        cookies: entry.request.cookies,
        postData: entry.request.postData?.text,
      });
    },
    { urls },
    ["requestHeaders"]
  );

  api.webRequest.onHeadersReceived.addListener(
    (details) => {
      const session = getPrimarySession();
      if (!session || session.paused || session.skippedNoise.has(details.requestId)) return;
      if (!modeWantsNetwork(session.mode)) return;
      const entry = ensureHarEntry(session, details.requestId);
      entry.response.status = details.statusCode || 0;
      entry.response.statusText = details.statusLine || "";
      entry.response.headers = headersObjectToArray(details.responseHeaders);
      entry.response.cookies = cookiesFromSetCookie(entry.response.headers);
      const ct = entry.response.headers.find((h) => h.name.toLowerCase() === "content-type");
      if (ct) entry.response.content.mimeType = ct.value.split(";")[0].trim();
      const cl = entry.response.headers.find((h) => h.name.toLowerCase() === "content-length");
      if (cl) entry.response.bodySize = Number(cl.value) || -1;
      captureResponseBody(details, entry);
      recordEvent(details.tabId, "network", "response", {
        status: entry.response.status,
        url: entry.request.url || details.url,
        headers: entry.response.headers,
        cookies: entry.response.cookies,
      });
      schedulePublishStats(details.tabId);
    },
    { urls },
    ["responseHeaders", "blocking"]
  );

  api.webRequest.onCompleted.addListener(
    (details) => {
      const session = getPrimarySession();
      if (!session) return;
      if (session.skippedNoise.has(details.requestId)) {
        session.skippedNoise.delete(details.requestId);
        return;
      }
      if (!modeWantsNetwork(session.mode)) return;
      finalizeHarEntry(session, details.requestId);
      schedulePublishStats(details.tabId);
      schedulePersistActive();
    },
    { urls }
  );

  api.webRequest.onErrorOccurred.addListener((details) => {
    const session = getPrimarySession();
    if (!session) return;
    if (session.skippedNoise.has(details.requestId)) {
      session.skippedNoise.delete(details.requestId);
      return;
    }
    if (!modeWantsNetwork(session.mode)) return;
    const entry = session.harPending.get(details.requestId);
    if (entry) {
      entry.response.status = 0;
      entry.response.statusText = details.error || "error";
      finalizeHarEntry(session, details.requestId);
    }
    recordEvent(details.tabId, "network", "loading_failed", {
      url: details.url,
      errorText: details.error,
    });
    schedulePublishStats(details.tabId);
  }, { urls });
}

async function refreshPageCookies(tabId, pageUrl) {
  const session = getPrimarySession();
  if (!session) return;
  try {
    const url = pageUrl || session.pageUrl;
    if (!url || !api.cookies?.getAll) return;
    const cookies = await api.cookies.getAll({ url });
    session.pageCookies = (cookies || []).map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite,
    }));
  } catch {
    // ignore
  }
}

async function injectScripts(tabId) {
  try {
    await api.scripting.executeScript({
      target: { tabId },
      files: ["content-recorder.js", "content-logger.js"],
    });
    const session = getPrimarySession();
    const paused = !!session?.paused;
    await api.tabs.sendMessage(tabId, {
      type: "devtools-mcp-state",
      state: paused ? "paused" : "recording",
      paused,
    }).catch(() => {});
  } catch (err) {
    console.warn("[DevTools MCP Logger Firefox] inject failed:", err.message);
  }
}

function broadcastActionRecorderState(state, paused = false) {
  const msg = { type: "devtools-mcp-state", state, paused: !!paused };
  for (const tabId of activeSessions.keys()) {
    api.tabs.sendMessage(tabId, msg).catch(() => {});
  }
}

async function attachTab(tabId, mode, { isPrimary = false } = {}) {
  await settingsReady;
  let tab;
  try {
    tab = await api.tabs.get(tabId);
  } catch (err) {
    return { success: false, error: err.message || "Tab not found" };
  }
  if (!isRecordableUrl(tab.url || "")) {
    return { success: false, error: "Cannot record this page type" };
  }

  if (isPrimary || !captureRoot) {
    lastSession = null;
    await clearStoredSessions();
    captureRoot = createEmptySession(mode, {
      pageUrl: tab.url || "",
      pageTitle: tab.title || "",
      startedAt: new Date().toISOString(),
    });
  }

  activeSessions.set(tabId, captureRoot);
  bindWebRequestListeners();
  await refreshPageCookies(tabId, tab.url || "");
  await injectScripts(tabId);
  startFlushTimer();
  updateBadge(tabId, captureRoot);
  publishLiveStats(tabId);
  schedulePersistActive();

  if (isPrimary) {
    if (isMcpConfigured()) {
      await sendToMcpServer("/meta", "POST", {
        tabId: String(tabId),
        url: tab.url || "",
        title: tab.title || "",
        mode: captureRoot.mode,
      });
    }
    await Promise.allSettled([
      postToWebhook("hermes", {
        kind: "meta",
        tabId: String(tabId),
        pageUrl: tab.url || "",
        pageTitle: tab.title || "",
        mode: captureRoot.mode,
      }),
      postToWebhook("openclaw", {
        kind: "meta",
        tabId: String(tabId),
        pageUrl: tab.url || "",
        pageTitle: tab.title || "",
        mode: captureRoot.mode,
      }),
    ]);
    recordEvent(tabId, "console", "info", {
      text: `DevTools MCP Logger (Firefox) activated — recording ${captureRoot.mode}. Interact with pages until Stop.`,
      level: "info",
    });
  }

  return { success: true, mode: captureRoot.mode };
}

async function attachToTab(tabId, mode = "both") {
  return attachTab(tabId, mode, { isPrimary: true });
}

async function attachAdditionalTab(tabId) {
  if (!isRecordingActive() || activeSessions.has(tabId)) return { success: true };
  const mode = getPrimarySession()?.mode || "both";
  return attachTab(tabId, mode, { isPrimary: false });
}

function buildHar() {
  const session = getPrimarySession();
  if (!session) {
    return (
      lastSession?.har || {
        log: {
          version: "1.2",
          creator: { name: "DevTools MCP Logger Firefox", version: EXTENSION_VERSION },
          pages: [],
          entries: [],
        },
      }
    );
  }
  const pending = [];
  for (const e of session.harPending.values()) {
    if (e.request?.url && !e._finished) pending.push(e);
  }
  return {
    log: {
      version: "1.2",
      creator: { name: "DevTools MCP Logger Firefox", version: EXTENSION_VERSION },
      pages: [
        {
          startedDateTime: session.startedAt || new Date().toISOString(),
          id: "page_1",
          title: session.pageTitle || "DevTools MCP Logger capture",
          pageTimings: { onContentLoad: -1, onLoad: -1 },
          _url: session.pageUrl || "",
        },
      ],
      entries: [...session.harEntries, ...pending],
      _pageCookies: session.pageCookies || [],
      _attachedTabs: [...activeSessions.keys()],
      _engine: "firefox-webRequest",
    },
  };
}

function getJournal() {
  return getPrimarySession()?.journal || lastSession?.journal || [];
}

function getActions() {
  return getPrimarySession()?.actions || lastSession?.actions || [];
}

function getHarCount() {
  return buildHar().log.entries.length;
}

function getNetworkStat() {
  const session = getPrimarySession();
  if (!session) return lastSession?.har?.log?.entries?.length || 0;
  return new Set([
    ...session.networkRequestIds,
    ...[...session.harPending.keys()].filter((id) => session.harPending.get(id)?.request?.url),
  ]).size;
}

async function clearStoredSessions() {
  const all = await api.storage.local.get(null);
  const remove = Object.keys(all || {}).filter(
    (k) => k === LAST_SESSION_KEY || k.startsWith("capture_")
  );
  if (remove.length) await api.storage.local.remove(remove);
}

function compactHarForStorage(har) {
  const clone = JSON.parse(JSON.stringify(har || { log: { entries: [] } }));
  for (const e of clone.log?.entries || []) {
    delete e._requestId;
    if (e.response?.content) {
      delete e.response.content.text;
      delete e.response.content.encoding;
    }
  }
  return clone;
}

async function saveLastSession(capture) {
  lastSession = capture;
  try {
    await clearStoredSessions();
    await api.storage.local.set({
      [LAST_SESSION_KEY]: {
        ...capture,
        har: compactHarForStorage(capture.har),
        journal: (capture.journal || []).slice(-1500),
        actions: (capture.actions || []).slice(-1500),
      },
    });
  } catch (err) {
    console.warn("[DevTools MCP Logger Firefox] persist last session failed:", err.message);
  }
  return capture;
}

function snapshotCapture(tabId) {
  const session = getPrimarySession();
  const har = buildHar();
  const actions = session ? [...(session.actions || [])] : lastSession?.actions || [];
  const journal = session ? [...(session.journal || [])] : lastSession?.journal || [];
  const capture = {
    tabId,
    har,
    journal,
    actions,
    mode: session?.mode || lastSession?.mode || "both",
    pageUrl: session?.pageUrl || lastSession?.pageUrl || "",
    pageTitle: session?.pageTitle || lastSession?.pageTitle || "",
    stoppedAt: new Date().toISOString(),
    stats: {
      logs: journal.length,
      actions: actions.length,
      errors: journal.filter((e) => e.category === "error").length,
      network: getNetworkStat(),
      console: journal.filter((e) => e.category === "console").length,
      har: har.log.entries.length,
    },
  };
  saveLastSession(capture);
  return capture;
}

async function detachFromTab(tabId) {
  const session = getPrimarySession();
  if (!session) {
    return {
      success: true,
      saved: !!lastSession,
      harCount: lastSession?.har?.log?.entries?.length || 0,
      stats: lastSession?.stats || null,
    };
  }
  const capture = snapshotCapture(tabId);
  stopFlushTimer();
  await flushEvents(tabId);
  await sendToMcpServer(`/session/${tabId}`, "DELETE");
  await Promise.allSettled([
    postToWebhook("hermes", { kind: "session", tabId: String(tabId), capture }),
    postToWebhook("openclaw", { kind: "session", tabId: String(tabId), capture }),
  ]);

  for (const id of [...activeSessions.keys()]) {
    updateBadge(id, null);
    activeSessions.delete(id);
  }
  broadcastActionRecorderState("idle", false);
  captureRoot = null;
  try {
    await api.storage.session?.remove?.(ACTIVE_SESSIONS_KEY);
  } catch {
    // ignore
  }
  await api.storage.local.set({
    [LIVE_STATS_KEY]: {
      tabId,
      active: false,
      hasLastSession: true,
      harCount: capture.har?.log?.entries?.length || 0,
      networkCount: capture.stats?.network || 0,
      logs: capture.stats?.logs || 0,
      actions: capture.stats?.actions || 0,
      errors: capture.stats?.errors || 0,
      console: capture.stats?.console || 0,
      ts: Date.now(),
    },
  });
  return {
    success: true,
    saved: true,
    harCount: capture.har?.log?.entries?.length || 0,
    stats: capture.stats,
  };
}

function setPaused(tabId, paused) {
  const session = getPrimarySession();
  if (!session) return { success: false, error: "No active recording" };
  session.paused = !!paused;
  broadcastActionRecorderState(session.paused ? "paused" : "recording", session.paused);
  for (const id of activeSessions.keys()) updateBadge(id, session);
  recordEvent(tabId, "console", "info", {
    text: session.paused ? "Recording paused" : "Recording resumed",
    level: "info",
  });
  publishLiveStats(tabId);
  schedulePersistActive();
  return { success: true, paused: session.paused, mode: session.mode, active: true };
}

function summarizeForExport(entry) {
  const d = entry.data || {};
  if (entry.category === "action") {
    if (entry.type === "click") return `click ${d.meta?.selector || d.meta?.text || d.url || ""}`.trim();
    if (entry.type === "input") return `input ${d.value ?? ""} ${d.meta?.selector || ""}`.trim();
    if (entry.type === "navigation") return `${d.kind || "nav"} ${d.url || ""}`.trim();
    try {
      return JSON.stringify(d).slice(0, 200);
    } catch {
      return entry.type || "action";
    }
  }
  if (entry.category === "network") {
    if (entry.type === "request") return `${d.method || "GET"} ${d.url || ""}`;
    if (entry.type === "response") return `${d.status} ${d.url || ""}`;
    if (entry.type === "loading_failed") return `FAILED: ${d.errorText || ""}`;
  }
  if (entry.category === "console" || entry.category === "error") {
    return d.text || d.description || d.errorText || JSON.stringify(d);
  }
  try {
    return JSON.stringify(d).slice(0, 200);
  } catch {
    return "";
  }
}

function buildExportText(format) {
  const journal = getJournal();
  const actions = getActions();
  const har = buildHar();
  const session = getPrimarySession();
  const meta = session || lastSession || {};
  const pageUrl = meta.pageUrl || har.log.pages?.[0]?._url || "";
  const pageTitle = meta.pageTitle || har.log.pages?.[0]?.title || "";
  const pageCookies = session?.pageCookies || har.log._pageCookies || [];
  const stamp = new Date().toISOString();

  if (format === "actions" || format === "json") {
    return {
      filename: `devtools-mcp-actions-${stamp.replace(/[:.]/g, "-")}.json`,
      mime: "application/json",
      content: JSON.stringify(
        {
          exportedAt: stamp,
          version: EXTENSION_VERSION,
          engine: "firefox",
          pageUrl,
          pageTitle,
          mode: meta.mode || "both",
          eventCount: actions.length,
          events: actions,
        },
        null,
        2
      ),
      entryCount: actions.length,
    };
  }

  if (format === "har") {
    const clean = JSON.parse(JSON.stringify(har));
    for (const e of clean.log.entries || []) delete e._requestId;
    clean.log._userActions = actions;
    return {
      filename: `devtools-mcp-${stamp.replace(/[:.]/g, "-")}.har`,
      mime: "application/json",
      content: JSON.stringify(clean, null, 2),
      entryCount: clean.log.entries.length,
    };
  }

  const fmtHeaders = (headers) =>
    (headers || []).map((h) => `  - ${h.name}: ${h.value}`).join("\n") || "  (none)";
  const fmtCookies = (cookies) =>
    (cookies || [])
      .map((c) => `  - ${c.name}=${c.value}${c.domain ? ` (domain=${c.domain})` : ""}`)
      .join("\n") || "  (none)";
  const summarizeAction = (a) => {
    const metaSel = a.meta?.selector || "";
    if (a.type === "click") return `click (${a.x},${a.y}) ${metaSel || a.url || ""}`;
    if (a.type === "input") return `input value=${a.value ?? ""} ${metaSel}`;
    if (a.type === "navigation") return `navigation ${a.kind || ""} ${a.url || ""}`;
    return `${a.type || "action"} ${a.url || ""}`;
  };

  const lines = [];
  if (format === "md") {
    lines.push(`# DevTools MCP Logger export (Firefox)`);
    lines.push("");
    lines.push(`- **Exported:** ${stamp}`);
    lines.push(`- **Page:** ${pageTitle}`);
    lines.push(`- **URL:** ${pageUrl}`);
    lines.push(`- **HAR entries:** ${har.log.entries.length}`);
    lines.push(`- **User actions:** ${actions.length}`);
    lines.push(`- **Journal events:** ${journal.length}`);
    lines.push("");
    lines.push(`## Page cookies (${pageCookies.length})`);
    lines.push("```");
    lines.push(fmtCookies(pageCookies).replace(/^ {2}/gm, "") || "(none)");
    lines.push("```");
    lines.push("");
    lines.push(`## User actions (${actions.length})`);
    for (const a of actions) {
      lines.push(`- **[${a.timestamp || ""}]** \`${a.type || "action"}\` — ${summarizeAction(a)}`);
    }
    lines.push("");
    if (har.log.entries.length) {
      lines.push(`## Network requests (${har.log.entries.length})`);
      har.log.entries.forEach((e, i) => {
        lines.push(`### ${i + 1}. \`${e.request?.method || "GET"}\` ${e.response?.status ?? "?"} ${e.request?.url || ""}`);
        lines.push("**Request headers**\n```");
        lines.push(fmtHeaders(e.request?.headers).replace(/^ {2}/gm, ""));
        lines.push("```\n**Request cookies**\n```");
        lines.push(fmtCookies(e.request?.cookies).replace(/^ {2}/gm, ""));
        lines.push("```");
        if (e.request?.postData?.text) {
          lines.push("**Request body**\n```");
          lines.push(String(e.request.postData.text).slice(0, 8000));
          lines.push("```");
        }
        lines.push("**Response headers**\n```");
        lines.push(fmtHeaders(e.response?.headers).replace(/^ {2}/gm, ""));
        lines.push("```");
      });
    }
    lines.push(`## Journal (${journal.length})`);
    for (const e of journal) {
      lines.push(`- **[${e.timestamp}]** \`${e.category}/${e.type}\` — ${summarizeForExport(e)}`);
    }
  } else {
    lines.push(`DevTools MCP Logger export (Firefox)`);
    lines.push(`Exported: ${stamp}`);
    lines.push(`Page: ${pageTitle}`);
    lines.push(`URL: ${pageUrl}`);
    lines.push(`HAR entries: ${har.log.entries.length}`);
    lines.push(`User actions: ${actions.length}`);
    lines.push("");
    lines.push("=== PAGE COOKIES ===");
    lines.push(fmtCookies(pageCookies).replace(/^ {2}/gm, "") || "(none)");
    lines.push("\n=== USER ACTIONS ===");
    for (const a of actions) lines.push(`[${a.timestamp || ""}] ${a.type}: ${summarizeAction(a)}`);
    lines.push("\n=== NETWORK ===");
    har.log.entries.forEach((e, i) => {
      lines.push(`\n--- #${i + 1} ${e.request?.method || "GET"} ${e.response?.status ?? "?"} ${e.request?.url || ""}`);
      lines.push("Request headers:");
      lines.push(fmtHeaders(e.request?.headers).replace(/^ {2}/gm, ""));
      lines.push("Response headers:");
      lines.push(fmtHeaders(e.response?.headers).replace(/^ {2}/gm, ""));
    });
    lines.push("\n=== JOURNAL ===");
    for (const e of journal) {
      lines.push(`[${e.timestamp}] [${e.category}] ${e.type}: ${summarizeForExport(e)}`);
    }
  }

  const ext = format === "md" ? "md" : "txt";
  return {
    filename: `devtools-mcp-${stamp.replace(/[:.]/g, "-")}.${ext}`,
    mime: format === "md" ? "text/markdown" : "text/plain",
    content: lines.join("\n"),
    entryCount: Math.max(journal.length, har.log.entries.length, actions.length),
  };
}

async function prepareExport(format) {
  const result = buildExportText(format);
  if (format === "har" && result.entryCount === 0) {
    return {
      success: false,
      error: "No network requests recorded. Use Network or Both, then browse before exporting HAR.",
    };
  }
  if ((format === "actions" || format === "json") && result.entryCount === 0) {
    return {
      success: false,
      error: "No page actions recorded. Activate recording, then click/type on the page.",
    };
  }
  if ((format === "md" || format === "txt") && result.entryCount === 0) {
    return { success: false, error: "Nothing to export. Record a session first." };
  }
  const exportId = `export_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  await idbPutExport(exportId, {
    filename: result.filename,
    mime: result.mime,
    content: result.content,
    entryCount: result.entryCount,
  });
  return {
    success: true,
    exportId,
    filename: result.filename,
    mime: result.mime,
    entryCount: result.entryCount,
    bytes: result.content.length,
  };
}

async function ensureHostPermission(url) {
  try {
    const u = new URL(url);
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return { granted: true };
    const origin = `${u.protocol}//${u.host}/*`;
    const has = await api.permissions.contains({ origins: [origin] });
    if (has) return { granted: true };
    const granted = await api.permissions.request({ origins: [origin] });
    return { granted, origin };
  } catch (err) {
    return { granted: false, error: err.message };
  }
}

api.tabs.onRemoved.addListener((tabId) => {
  if (!activeSessions.has(tabId)) return;
  activeSessions.delete(tabId);
  updateBadge(tabId, null);
  if (activeSessions.size === 0 && captureRoot) {
    // Keep captureRoot alive so new tabs can join until Stop
    publishLiveStats(tabId);
  }
});

api.tabs.onCreated.addListener((tab) => {
  if (!isRecordingActive() || tab.id == null) return;
  attachAdditionalTab(tab.id).catch(() => {});
});

api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (isRecordingActive() && !activeSessions.has(tabId)) {
    if (changeInfo.status === "loading" || changeInfo.status === "complete" || changeInfo.url) {
      const url = changeInfo.url || tab?.url || "";
      if (isRecordableUrl(url)) attachAdditionalTab(tabId).catch(() => {});
    }
  }
  if (!activeSessions.has(tabId)) return;
  const session = getPrimarySession();
  if (changeInfo.status === "complete") injectScripts(tabId).catch(() => {});
  if (changeInfo.url && session) {
    session.pageUrl = changeInfo.url;
    refreshPageCookies(tabId, changeInfo.url).catch(() => {});
  }
  if (changeInfo.title && session) session.pageTitle = changeInfo.title;
});

api.tabs.onActivated.addListener((activeInfo) => {
  if (!isRecordingActive() || activeSessions.has(activeInfo.tabId)) return;
  attachAdditionalTab(activeInfo.tabId).catch(() => {});
});

api.storage.local.get([LAST_SESSION_KEY]).then((stored) => {
  if (stored?.[LAST_SESSION_KEY]?.har || stored?.[LAST_SESSION_KEY]?.journal) {
    lastSession = stored[LAST_SESSION_KEY];
  }
});

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "devtools-mcp-action") {
    recordUserAction(sender?.tab?.id, msg.event || {});
    sendResponse({ ok: true });
    return false;
  }
  if (msg?.type === "devtools-mcp-log") {
    const tabId = sender?.tab?.id;
    const level = msg.level || "log";
    const category = level === "error" || level === "exception" ? "error" : "console";
    recordEvent(tabId, category, level, {
      text: msg.text,
      level,
      stack: msg.stack,
      url: msg.url,
    });
    sendResponse({ ok: true });
    return false;
  }
  if (msg?.type === "devtools-mcp-get-state") {
    const active = isRecordingActive();
    const paused = !!getPrimarySession()?.paused;
    sendResponse({
      state: !active ? "idle" : paused ? "paused" : "recording",
      paused,
      version: EXTENSION_VERSION,
    });
    return false;
  }
  if (msg.action === "activate") {
    attachToTab(msg.tabId, msg.mode || "both").then(sendResponse);
    return true;
  }
  if (msg.action === "deactivate" || msg.action === "stop") {
    detachFromTab(msg.tabId).then(sendResponse);
    return true;
  }
  if (msg.action === "pause") {
    sendResponse(setPaused(msg.tabId, true));
    return false;
  }
  if (msg.action === "resume") {
    sendResponse(setPaused(msg.tabId, false));
    return false;
  }
  if (msg.action === "getStatus") {
    const session = getPrimarySession();
    const journal = getJournal();
    sendResponse({
      active: !!session,
      following: false,
      awaitingTab: false,
      paused: !!session?.paused,
      mode: session?.mode || lastSession?.mode || null,
      harCount: getHarCount(),
      networkCount: getNetworkStat(),
      hasLastSession: !!lastSession && !session,
      lastSessionAt: lastSession?.stoppedAt || null,
      filterNoiseTraffic: settingsCache.filterNoiseTraffic !== false,
      mcpConfigured: isMcpConfigured(),
      tip: session
        ? `Recording ${activeSessions.size || 1} tab(s) via Firefox webRequest (logs/network/actions).`
        : null,
      stats: session
        ? {
            logs: journal.length,
            actions: getActions().length,
            errors: journal.filter((e) => e.category === "error").length,
            network: getNetworkStat(),
            console: journal.filter((e) => e.category === "console").length,
            har: getHarCount(),
          }
        : lastSession?.stats || {
            logs: journal.length,
            actions: getActions().length,
            errors: 0,
            network: 0,
            console: 0,
            har: 0,
          },
      version: EXTENSION_VERSION,
      engine: "firefox",
    });
    return false;
  }
  if (msg.action === "getJournal") {
    const session = getPrimarySession();
    const journal = getJournal();
    if (msg.statsOnly) {
      sendResponse({
        active: !!session,
        paused: !!session?.paused,
        mode: session?.mode || lastSession?.mode || null,
        harCount: getHarCount(),
        networkCount: getNetworkStat(),
        hasLastSession: !!lastSession && !session,
        stats: {
          logs: journal.length,
          actions: getActions().length,
          errors: journal.filter((e) => e.category === "error").length,
          network: getNetworkStat(),
          console: journal.filter((e) => e.category === "console").length,
        },
      });
      return false;
    }
    sendResponse({
      journal,
      active: !!session,
      paused: !!session?.paused,
      mode: session?.mode || lastSession?.mode || null,
      harCount: getHarCount(),
      networkCount: getNetworkStat(),
      hasLastSession: !!lastSession && !session,
    });
    return false;
  }
  if (msg.action === "getHar") {
    const har = buildHar();
    sendResponse({
      har,
      entryCount: har.log.entries.length,
      active: !!getPrimarySession(),
      hasLastSession: !!lastSession,
    });
    return false;
  }
  if (msg.action === "export") {
    prepareExport(msg.format || "har")
      .then((result) => {
        api.storage.local.set({ lastExportResult: { ...result, ts: Date.now() } });
        sendResponse(result);
      })
      .catch((err) => {
        const fail = { success: false, error: err.message || String(err), ts: Date.now() };
        api.storage.local.set({ lastExportResult: fail });
        sendResponse(fail);
      });
    return true;
  }
  if (msg.action === "clearHar" || msg.action === "clearLastSession") {
    const session = getPrimarySession();
    if (session) {
      session.harEntries = [];
      session.harPending.clear();
      session.networkRequestIds.clear();
      session.journal = [];
      session.actions = [];
    }
    lastSession = null;
    clearStoredSessions().then(() => sendResponse({ success: true }));
    return true;
  }
  if (msg.action === "getActiveTabs") {
    sendResponse({ tabs: [...activeSessions.keys()] });
    return false;
  }
  if (msg.action === "checkMcpServer") {
    checkMcpServer().then(sendResponse);
    return true;
  }
  if (msg.action === "getSettings") {
    loadSettings().then(sendResponse);
    return true;
  }
  if (msg.action === "saveSettings") {
    (async () => {
      const next = { ...DEFAULT_SETTINGS, ...(msg.settings || {}) };
      if (next.mcpEnabled && next.mcpUrl) {
        const perm = await ensureHostPermission(next.mcpUrl);
        if (!perm.granted) {
          sendResponse({
            success: false,
            error: perm.error || "Host permission denied for MCP endpoint",
            permission: perm,
          });
          return;
        }
      }
      for (const kind of ["hermes", "openclaw"]) {
        if (next[`${kind}Enabled`] && next[`${kind}Url`]) {
          const perm = await ensureHostPermission(next[`${kind}Url`]);
          if (!perm.granted) {
            sendResponse({
              success: false,
              error: perm.error || `Host permission denied for ${kind} endpoint`,
              permission: perm,
            });
            return;
          }
        }
      }
      const saved = await saveSettings(next);
      sendResponse({ success: true, settings: saved });
    })();
    return true;
  }
});
