/**
 * DevTools MCP Logger - Background Service Worker
 *
 * Modes: logs | network | both
 * Pause keeps debugger attached but skips new events.
 * HAR is built from Network CDP events (pending + finished).
 */

const DEFAULT_SETTINGS = {
  mcpEnabled: false,
  mcpUrl: "",
  authType: "none", // none | bearer | basic | header
  authToken: "",
  authUsername: "",
  authPassword: "",
  authHeaderName: "Authorization",
  authHeaderValue: "",
  /** Skip analytics / ads / trackers in HAR + network journal (default on) */
  filterNoiseTraffic: true,
};

const FLUSH_INTERVAL_MS = 1000;
const MAX_BATCH_SIZE = 50;
const MAX_HAR_ENTRIES = 2000;
const MAX_BODY_BYTES = 256 * 1024;
const EXTENSION_VERSION = "1.3.2";
const LAST_SESSION_KEY = "lastSession";
const ACTIVE_SESSIONS_KEY = "activeRecordings";

/** @type {Map<number, object>} */
const activeSessions = new Map();
/** Single saved capture after Stop (replaced on each new recording) */
let lastSession = null;

/** @type {typeof DEFAULT_SETTINGS} */
let settingsCache = { ...DEFAULT_SETTINGS };
const settingsReady = loadSettings().then((s) => {
  settingsCache = s;
  return s;
});

/** Domains/paths that are usually useless for agent automation HAR */
const NOISE_PATTERNS = [
  /google-analytics\.com/i,
  /googletagmanager\.com/i,
  /googleadservices\.com/i,
  /googlesyndication\.com/i,
  /doubleclick\.net/i,
  /adservice\.google\./i,
  /pagead2\.googlesyndication/i,
  /google\.com\/pagead/i,
  /google\.com\/ads/i,
  /facebook\.net/i,
  /facebook\.com\/tr/i,
  /facebook\.com\/privacy_sandbox/i,
  /connect\.facebook\.net/i,
  /hotjar\.com/i,
  /static\.hotjar/i,
  /clarity\.ms/i,
  /mixpanel\.com/i,
  /segment\.(io|com)/i,
  /amplitude\.com/i,
  /fullstory\.com/i,
  /mouseflow\.com/i,
  /newrelic\.com/i,
  /nr-data\.net/i,
  /scorecardresearch\.com/i,
  /quantserve\.com/i,
  /outbrain\.com/i,
  /taboola\.com/i,
  /adsystem\.amazon/i,
  /adnxs\.com/i,
  /criteo\.com/i,
  /twitter\.com\/i\/adsct/i,
  /ads-twitter\.com/i,
  /linkedin\.com\/px/i,
  /px\.ads\.linkedin/i,
  /snap\.licdn\.com/i,
  /bat\.bing\.com/i,
  /analytics\.tiktok\.com/i,
  /sentry\.io/i,
  /bugsnag\.com/i,
  /browser-intake-datadoghq/i,
  /cdn\.cookielaw\.org/i,
  /onetrust\.com/i,
  /optimizely\.com/i,
  /crazyegg\.com/i,
  /heap-api\.com/i,
  /heapanalytics\.com/i,
  /pingdom\.net/i,
  /rum\.hlx\./i,
  /cloudflareinsights\.com/i,
  /static\.cloudflareinsights/i,
  /yieldify\.com/i,
  /braze\.com/i,
  /intercom\.io/i,
  /intercomcdn\.com/i,
];

function isNoiseUrl(url) {
  if (!url || typeof url !== "string") return false;
  if (url.startsWith("data:") || url.startsWith("blob:")) return true;
  return NOISE_PATTERNS.some((re) => re.test(url));
}

function shouldSkipNetworkUrl(url) {
  return settingsCache.filterNoiseTraffic !== false && isNoiseUrl(url);
}

function isMcpConfigured(settings = settingsCache) {
  return !!(settings.mcpEnabled && settings.mcpUrl && String(settings.mcpUrl).trim());
}

function updateBadge(tabId, session) {
  if (!session) {
    chrome.action.setBadgeText({ text: "", tabId });
    return;
  }
  if (session.paused) {
    chrome.action.setBadgeText({ text: "PAUS", tabId });
    chrome.action.setBadgeBackgroundColor({ color: "#f9e2af", tabId });
  } else {
    chrome.action.setBadgeText({ text: "REC", tabId });
    chrome.action.setBadgeBackgroundColor({ color: "#e53935", tabId });
  }
}

async function loadSettings() {
  const stored = await chrome.storage.local.get("settings");
  const merged = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
  // Migrate old installs that always pointed at localhost MCP
  if (stored.settings && stored.settings.mcpEnabled === undefined) {
    const url = (stored.settings.mcpUrl || "").trim();
    merged.mcpEnabled = !!(url && url !== "http://127.0.0.1:9223" && url !== "http://localhost:9223");
    if (!merged.mcpEnabled && (url === "http://127.0.0.1:9223" || url === "http://localhost:9223")) {
      merged.mcpUrl = "";
    }
  }
  if (merged.filterNoiseTraffic === undefined) merged.filterNoiseTraffic = true;
  settingsCache = merged;
  return merged;
}

async function saveSettings(partial) {
  const current = await loadSettings();
  const next = { ...current, ...partial };
  await chrome.storage.local.set({ settings: next });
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
      if (settings.authToken) {
        headers.Authorization = `Bearer ${settings.authToken}`;
      }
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
    console.error("[DevTools MCP Logger] MCP send failed:", err.message);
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
    const resp = await fetch(url, {
      method: "GET",
      headers: buildAuthHeaders(settings),
    });
    if (!resp.ok) {
      return { connected: false, configured: true, status: resp.status, url };
    }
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

async function flushEvents(tabId) {
  const session = activeSessions.get(tabId);
  if (!session || session.eventBuffer.length === 0) return;
  if (!isMcpConfigured()) {
    session.eventBuffer.length = 0;
    return;
  }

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
  if (!session || session.paused) return;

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
  schedulePersistActive();
}

function modeWantsNetwork(mode) {
  return mode === "network" || mode === "both";
}

function modeWantsLogs(mode) {
  return mode === "logs" || mode === "both";
}

function createEmptySession(mode, extras = {}) {
  return {
    attached: true,
    mode: mode || "both",
    paused: false,
    eventBuffer: [],
    journal: [],
    flushTimer: null,
    harPending: new Map(),
    harEntries: [],
    networkRequestIds: new Set(),
    skippedNoise: new Set(),
    startedAt: new Date().toISOString(),
    pageUrl: "",
    pageTitle: "",
    ...extras,
  };
}

let persistTimer = null;
function schedulePersistActive() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistActiveSessions().catch(() => {});
  }, 1200);
}

async function persistActiveSessions() {
  const dump = {};
  for (const [tabId, s] of activeSessions.entries()) {
    dump[String(tabId)] = {
      mode: s.mode,
      paused: !!s.paused,
      startedAt: s.startedAt,
      pageUrl: s.pageUrl,
      pageTitle: s.pageTitle,
      journal: (s.journal || []).slice(-3000),
      harEntries: (s.harEntries || []).slice(-MAX_HAR_ENTRIES).map((e) => {
        try {
          const c = JSON.parse(JSON.stringify(e));
          delete c._requestId;
          if (c.response?.content) {
            delete c.response.content.text;
            delete c.response.content.encoding;
          }
          return c;
        } catch {
          return e;
        }
      }),
      networkIds: [...(s.networkRequestIds || [])],
    };
  }
  try {
    await chrome.storage.session.set({ [ACTIVE_SESSIONS_KEY]: dump });
  } catch {
    // session storage may be unavailable in older builds — ignore
  }
}

async function clearActiveRecordingsStore() {
  try {
    await chrome.storage.session.remove(ACTIVE_SESSIONS_KEY);
  } catch {
    // ignore
  }
}

/** Recreate in-memory session if debugger is still attached after SW restart */
function ensureLiveSession(tabId) {
  if (activeSessions.has(tabId)) return activeSessions.get(tabId);
  const session = createEmptySession("both", { restored: true });
  activeSessions.set(tabId, session);
  // Enrich from storage + re-enable domains asynchronously
  hydrateRestoredSession(tabId).catch(() => {});
  return session;
}

async function hydrateRestoredSession(tabId) {
  let saved = null;
  try {
    const stored = await chrome.storage.session.get(ACTIVE_SESSIONS_KEY);
    const dump = stored?.[ACTIVE_SESSIONS_KEY] || {};
    saved = dump[String(tabId)] || dump[tabId] || null;
  } catch {
    // ignore
  }
  let session = activeSessions.get(tabId);
  if (!session) {
    session = createEmptySession(saved?.mode || "both", { restored: true });
    activeSessions.set(tabId, session);
  }
  if (saved) {
    session.mode = saved.mode || session.mode || "both";
    session.paused = !!saved.paused;
    session.startedAt = saved.startedAt || session.startedAt;
    session.pageUrl = saved.pageUrl || session.pageUrl;
    session.pageTitle = saved.pageTitle || session.pageTitle;
    if ((!session.journal || session.journal.length === 0) && saved.journal) {
      session.journal = saved.journal;
    }
    if ((!session.harEntries || session.harEntries.length === 0) && saved.harEntries) {
      session.harEntries = saved.harEntries;
    }
    if (saved.networkIds?.length) {
      for (const id of saved.networkIds) session.networkRequestIds.add(id);
    }
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    session.pageUrl = tab.url || session.pageUrl;
    session.pageTitle = tab.title || session.pageTitle;
  } catch {
    // ignore
  }
  await enableDomains(tabId, session.mode);
  if (!session.flushTimer) startFlushTimer(tabId);
  updateBadge(tabId, session);
}

async function restoreActiveSessionsFromDebugger() {
  await settingsReady;
  let targets = [];
  try {
    targets = await chrome.debugger.getTargets();
  } catch {
    return;
  }
  const attached = targets.filter((t) => t.tabId != null && t.attached);
  for (const t of attached) {
    if (!activeSessions.has(t.tabId)) {
      ensureLiveSession(t.tabId);
      await hydrateRestoredSession(t.tabId);
    }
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
      _hasResponse: false,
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
    ssl: timing.sslStart >= 0 && timing.sslEnd >= 0 ? timing.sslEnd - timing.sslStart : -1,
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

function toHarEntry(entry) {
  const harEntry = {
    _requestId: entry.requestId,
    startedDateTime: entry.startedDateTime,
    time: entry.time || 0,
    request: entry.request,
    response: {
      status: entry.response.status,
      statusText: entry.response.statusText,
      httpVersion: entry.response.httpVersion,
      cookies: entry.response.cookies,
      headers: entry.response.headers,
      content: {
        size: entry.response.content.size || 0,
        mimeType: entry.response.content.mimeType || "",
      },
      redirectURL: entry.response.redirectURL || "",
      headersSize: entry.response.headersSize,
      bodySize: entry.response.bodySize,
    },
    cache: entry.cache || {},
    timings: entry.timings,
    pageref: entry.pageref || "page_1",
  };
  if (entry.response.content.text != null) {
    harEntry.response.content.text = entry.response.content.text;
  }
  if (entry.response.content.encoding) {
    harEntry.response.content.encoding = entry.response.content.encoding;
  }
  if (entry.response.content.comment) {
    harEntry.response.content.comment = entry.response.content.comment;
  }
  if (entry.serverIPAddress) harEntry.serverIPAddress = entry.serverIPAddress;
  if (entry.connection) harEntry.connection = entry.connection;
  if (entry._resourceType) harEntry._resourceType = entry._resourceType;
  if (entry.response._error) harEntry.response._error = entry.response._error;
  return harEntry;
}

function patchHarEntryBody(session, requestId, content) {
  const target = session.harEntries.find((e) => e._requestId === requestId);
  if (!target) return;
  if (content.text != null) target.response.content.text = content.text;
  if (content.encoding) target.response.content.encoding = content.encoding;
  if (content.comment) target.response.content.comment = content.comment;
  if (content.size) target.response.content.size = content.size;
}

function finalizeHarEntry(session, requestId) {
  const entry = session.harPending.get(requestId);
  if (!entry || entry._finished) return;
  if (!entry.request.url) {
    session.harPending.delete(requestId);
    return;
  }
  entry._finished = true;

  if (entry.monotime != null && entry._endMonotime != null) {
    entry.time = Math.max(0, (entry._endMonotime - entry.monotime) * 1000);
  }

  session.harEntries.push(toHarEntry(entry));
  session.harPending.delete(requestId);
  session.networkRequestIds.add(requestId);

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
    const byteLen =
      encoding === "base64"
        ? Math.floor((text.length * 3) / 4)
        : new TextEncoder().encode(text).length;
    if (byteLen > MAX_BODY_BYTES) {
      text = text.slice(
        0,
        encoding === "base64" ? Math.floor((MAX_BODY_BYTES * 4) / 3) : MAX_BODY_BYTES
      );
      entry.response.content.comment = `truncated to ${MAX_BODY_BYTES} bytes`;
    }
    entry.response.content.text = text;
    if (encoding) entry.response.content.encoding = encoding;
    if (!entry.response.content.size) entry.response.content.size = byteLen;
  } catch {
    // Bodies unavailable for redirects, opaque, or discarded responses
  }
}

function buildHar(tabId) {
  const session = activeSessions.get(tabId);
  if (!session) {
    return (
      lastSession?.har || {
        log: {
          version: "1.2",
          creator: { name: "DevTools MCP Logger", version: EXTENSION_VERSION },
          pages: [],
          entries: [],
        },
      }
    );
  }

  // Include unfinished requests so Export HAR never shows 0 while Network > 0
  const pending = [...session.harPending.values()]
    .filter((e) => e.request.url && !e._finished)
    .map((e) => toHarEntry(e));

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
          pageTimings: { onContentLoad: -1, onLoad: -1 },
          _url: pageUrl,
        },
      ],
      entries,
    },
  };
}

function getJournal(tabId) {
  const session = activeSessions.get(tabId);
  if (session) return session.journal || [];
  return lastSession?.journal || [];
}

function getHarCount(tabId) {
  return buildHar(tabId).log.entries.length;
}

function getNetworkStat(tabId) {
  const session = activeSessions.get(tabId);
  if (session) {
    const pending = [...session.harPending.keys()].filter((id) => {
      const e = session.harPending.get(id);
      return e?.request?.url;
    });
    return new Set([...session.networkRequestIds, ...pending]).size;
  }
  return lastSession?.har?.log?.entries?.length || 0;
}

function compactHarForStorage(har) {
  const clone = JSON.parse(JSON.stringify(har || { log: { entries: [] } }));
  for (const e of clone.log?.entries || []) {
    delete e._requestId;
    if (e.response?.content) {
      // Drop bodies to keep a single last-session small
      delete e.response.content.text;
      delete e.response.content.encoding;
    }
    if (e.request?.postData?.text && e.request.postData.text.length > 2048) {
      e.request.postData.text = e.request.postData.text.slice(0, 2048);
      e.request.postData.comment = "truncated for storage";
    }
  }
  return clone;
}

function compactJournalForStorage(journal) {
  const list = Array.isArray(journal) ? journal : [];
  // Keep last 2000 events max in stored session
  return list.slice(-2000).map((e) => {
    const data = e.data || {};
    // Drop bulky nested headers/stack from stored copy when huge
    const slim = { ...data };
    if (slim.headers && typeof slim.headers === "object") {
      const keys = Object.keys(slim.headers);
      if (keys.length > 40) slim.headers = { _truncated: true, count: keys.length };
    }
    if (Array.isArray(slim.stackTrace) && slim.stackTrace.length > 10) {
      slim.stackTrace = slim.stackTrace.slice(0, 10);
    }
    return { timestamp: e.timestamp, type: e.type, category: e.category, data: slim };
  });
}

async function clearStoredSessions() {
  const all = await chrome.storage.local.get(null);
  const remove = Object.keys(all || {}).filter(
    (k) => k === LAST_SESSION_KEY || k.startsWith("capture_")
  );
  if (remove.length) await chrome.storage.local.remove(remove);
}

async function saveLastSession(capture) {
  lastSession = capture;
  try {
    await clearStoredSessions();
    await chrome.storage.local.set({
      [LAST_SESSION_KEY]: {
        ...capture,
        har: compactHarForStorage(capture.har),
        journal: compactJournalForStorage(capture.journal),
      },
    });
  } catch (err) {
    console.warn("[DevTools MCP Logger] Failed to persist last session:", err.message);
  }
  return capture;
}

function snapshotCapture(tabId) {
  const session = activeSessions.get(tabId);
  const har = buildHar(tabId);
  const capture = {
    tabId,
    har,
    journal: session ? [...(session.journal || [])] : lastSession?.journal || [],
    mode: session?.mode || lastSession?.mode || "both",
    pageUrl: session?.pageUrl || lastSession?.pageUrl || "",
    pageTitle: session?.pageTitle || lastSession?.pageTitle || "",
    stoppedAt: new Date().toISOString(),
    stats: session
      ? {
          logs: (session.journal || []).length,
          errors: (session.journal || []).filter((e) => e.category === "error").length,
          network: getNetworkStat(tabId),
          console: (session.journal || []).filter((e) => e.category === "console").length,
          har: har.log.entries.length,
        }
      : lastSession?.stats || null,
  };
  // Fire-and-forget persist (only one last session)
  saveLastSession(capture);
  return capture;
}

// ─── Chrome Debugger Event Handler ─────────────────────────────────────────────

function onDebuggerEvent(source, method, params) {
  const tabId = source.tabId;
  // SW may have restarted while debugger stayed attached — recreate session shell
  const session = ensureLiveSession(tabId);
  if (!session || session.paused) return;

  const isNetwork = method.startsWith("Network.");
  if (isNetwork && !modeWantsNetwork(session.mode)) return;
  if (!isNetwork && !modeWantsLogs(session.mode) && !method.startsWith("Page.frame")) {
    if (method === "Page.frameNavigated" && params.frame?.parentId == null && params.frame?.url) {
      session.pageUrl = params.frame.url;
    }
    if (!modeWantsLogs(session.mode)) return;
  }

  if (isNetwork && session.skippedNoise?.has(params.requestId)) {
    if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
      session.skippedNoise.delete(params.requestId);
    }
    return;
  }

  if (method === "Network.requestWillBeSent") {
    const req = params.request || {};
    if (shouldSkipNetworkUrl(req.url)) {
      if (!session.skippedNoise) session.skippedNoise = new Set();
      session.skippedNoise.add(params.requestId);
      return;
    }
    const entry = ensureHarEntry(session, params.requestId);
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
        mimeType:
          req.headers?.["Content-Type"] ||
          req.headers?.["content-type"] ||
          "application/octet-stream",
        text: req.postData,
      };
      entry.request.bodySize = new TextEncoder().encode(req.postData).length;
    }
    session.networkRequestIds.add(params.requestId);

    recordEvent(tabId, "network", "request", {
      requestId: params.requestId,
      url: req.url,
      method: req.method,
      type: params.type,
      timestamp: params.timestamp,
    });
  } else if (method === "Network.responseReceived") {
    const res = params.response || {};
    if (shouldSkipNetworkUrl(res.url)) {
      if (!session.skippedNoise) session.skippedNoise = new Set();
      session.skippedNoise.add(params.requestId);
      session.harPending.delete(params.requestId);
      return;
    }
    const entry = ensureHarEntry(session, params.requestId);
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
    entry._hasResponse = true;
    if (!entry.request.url && res.url) entry.request.url = res.url;
    session.networkRequestIds.add(params.requestId);

    recordEvent(tabId, "network", "response", {
      requestId: params.requestId,
      url: res.url,
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
      mimeType: res.mimeType,
      timing: res.timing,
    });
  } else if (method === "Network.dataReceived") {
    const entry = session.harPending.get(params.requestId);
    if (entry && typeof params.dataLength === "number") {
      entry.response.content.size =
        (entry.response.content.size || 0) + params.dataLength;
    }
  } else if (method === "Network.loadingFinished") {
    const entry = session.harPending.get(params.requestId);
    if (entry) {
      entry._endMonotime = params.timestamp;
      entry.response.bodySize =
        typeof params.encodedDataLength === "number" ? params.encodedDataLength : -1;
      if (!entry.response.content.size && params.encodedDataLength) {
        entry.response.content.size = params.encodedDataLength;
      }
      const bodyPromise = maybeFetchBody(tabId, params.requestId, entry);
      // Finalize immediately so Export HAR count stays in sync with Network
      finalizeHarEntry(session, params.requestId);
      bodyPromise.then(() => {
        if (entry.response.content.text != null) {
          patchHarEntryBody(session, params.requestId, entry.response.content);
        }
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
    if (modeWantsLogs(session.mode)) {
      recordEvent(tabId, "error", "network_error", {
        requestId: params.requestId,
        errorText: params.errorText,
      });
    }
  } else if (method === "Runtime.consoleAPICalled") {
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
  } else if (method === "Runtime.exceptionThrown") {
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
  } else if (method === "Page.loadEventFired") {
    recordEvent(tabId, "performance", "page_load", { timestamp: params.timestamp });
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
  } else if (method === "DOM.documentUpdated") {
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
  } else if (method === "Debugger.scriptParsed") {
    if (params.url && params.url.length > 0) {
      recordEvent(tabId, "source", "script_parsed", {
        scriptId: params.scriptId,
        url: params.url,
        startLine: params.startLine,
        endLine: params.endLine,
        hash: params.hash,
      });
    }
  } else if (method === "Performance.metrics") {
    recordEvent(tabId, "performance", "metrics", {
      metrics: params.metrics,
      title: params.title,
    });
  } else if (method === "Log.entryAdded") {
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

// ─── Attach / Detach / Pause ───────────────────────────────────────────────────

async function enableDomains(tabId, mode) {
  const cmds = [];
  if (modeWantsNetwork(mode)) {
    // Prefer simple enable — some Chromium builds reject buffer size options
    cmds.push(
      chrome.debugger
        .sendCommand({ tabId }, "Network.enable", { maxPostDataSize: MAX_BODY_BYTES })
        .catch(() => chrome.debugger.sendCommand({ tabId }, "Network.enable", {}))
    );
    cmds.push(
      chrome.debugger
        .sendCommand({ tabId }, "Network.setCacheDisabled", { cacheDisabled: true })
        .catch(() => {})
    );
  }
  if (modeWantsLogs(mode)) {
    cmds.push(
      chrome.debugger.sendCommand({ tabId }, "Runtime.enable", {}),
      chrome.debugger.sendCommand({ tabId }, "Page.enable", {}),
      chrome.debugger.sendCommand({ tabId }, "Log.enable", {}),
      // Skip DOM.enable — floods journal and rarely helps agent automation HAR
      chrome.debugger.sendCommand({ tabId }, "Performance.enable", {}),
      chrome.debugger.sendCommand({ tabId }, "Debugger.enable", {})
    );
  } else if (modeWantsNetwork(mode)) {
    cmds.push(chrome.debugger.sendCommand({ tabId }, "Page.enable", {}));
  }
  const results = await Promise.allSettled(cmds);
  const failed = results.filter((r) => r.status === "rejected");
  if (failed.length) {
    console.warn(
      "[DevTools MCP Logger] Some CDP domains failed:",
      failed.map((f) => f.reason?.message || f.reason)
    );
  }
}

async function attachToTab(tabId, mode = "both") {
  if (!["logs", "network", "both"].includes(mode)) {
    return { success: false, error: "Invalid mode" };
  }
  if (activeSessions.has(tabId)) {
    return { success: false, error: "Already recording on this tab" };
  }

  // New recording replaces any previous saved session
  lastSession = null;
  await clearStoredSessions();
  await clearActiveRecordingsStore();

  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (err) {
    // Already attached (e.g. after SW restart) — reuse
    if (!/already attached/i.test(err.message || "")) {
      return { success: false, error: err.message };
    }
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

  activeSessions.set(
    tabId,
    createEmptySession(mode, {
      pageUrl,
      pageTitle,
      startedAt: new Date().toISOString(),
    })
  );

  await enableDomains(tabId, mode);
  await persistActiveSessions();

  if (isMcpConfigured()) {
    try {
      await sendToMcpServer("/meta", "POST", {
        tabId: String(tabId),
        url: pageUrl,
        title: pageTitle,
        mode,
      });
    } catch {
      // ignore
    }
  }

  startFlushTimer(tabId);
  updateBadge(tabId, activeSessions.get(tabId));

  const modeLabel =
    mode === "logs" ? "logs" : mode === "network" ? "network traffic" : "logs + network";
  recordEvent(tabId, "console", "info", {
    text: `DevTools MCP Logger activated — recording ${modeLabel}. Interact with the page (or reload) to capture traffic.`,
    level: "info",
  });

  return { success: true, mode };
}

async function detachFromTab(tabId) {
  const session = activeSessions.get(tabId);
  if (!session) {
    return {
      success: true,
      saved: !!lastSession,
      harCount: lastSession?.har?.log?.entries?.length || 0,
      stats: lastSession?.stats || null,
    };
  }

  const capture = snapshotCapture(tabId);
  stopFlushTimer(tabId);
  await flushEvents(tabId);
  await sendToMcpServer(`/session/${tabId}`, "DELETE");

  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Tab might already be closed
  }

  activeSessions.delete(tabId);
  updateBadge(tabId, null);
  await clearActiveRecordingsStore();
  return {
    success: true,
    saved: true,
    harCount: capture.har?.log?.entries?.length || 0,
    stats: capture.stats,
    mode: capture.mode,
  };
}

function setPaused(tabId, paused) {
  const session = activeSessions.get(tabId);
  if (!session) return { success: false, error: "Not recording", paused: false };

  const next = !!paused;
  if (next === session.paused) {
    return { success: true, paused: session.paused, mode: session.mode, active: true };
  }

  if (next) {
    // Log pause marker while still recording, then freeze
    recordEvent(tabId, "console", "info", {
      text: "Recording paused",
      level: "info",
    });
    session.paused = true;
  } else {
    session.paused = false;
    recordEvent(tabId, "console", "info", {
      text: "Recording resumed",
      level: "info",
    });
  }

  updateBadge(tabId, session);
  schedulePersistActive();
  return { success: true, paused: session.paused, mode: session.mode, active: true };
}

function buildExportText(tabId, format) {
  const journal = getJournal(tabId);
  const har = buildHar(tabId);
  const session = activeSessions.get(tabId);
  const meta = session || lastSession || {};
  const pageUrl = meta.pageUrl || har.log.pages?.[0]?._url || "";
  const pageTitle = meta.pageTitle || har.log.pages?.[0]?.title || "";
  const stamp = new Date().toISOString();

  if (format === "har") {
    const clean = JSON.parse(JSON.stringify(har));
    for (const e of clean.log.entries || []) {
      delete e._requestId;
    }
    return {
      filename: `devtools-mcp-${stamp.replace(/[:.]/g, "-")}.har`,
      mime: "application/json",
      content: JSON.stringify(clean, null, 2),
      entryCount: clean.log.entries.length,
    };
  }

  const lines = [];
  if (format === "md") {
    lines.push(`# DevTools MCP Logger export`);
    lines.push("");
    lines.push(`- **Exported:** ${stamp}`);
    lines.push(`- **Page:** ${pageTitle}`);
    lines.push(`- **URL:** ${pageUrl}`);
    lines.push(`- **HAR entries:** ${har.log.entries.length}`);
    lines.push(`- **Journal events:** ${journal.length}`);
    lines.push("");
    if (har.log.entries.length) {
      lines.push(`## Network (${har.log.entries.length})`);
      lines.push("");
      for (const e of har.log.entries) {
        const status = e.response?.status ?? "?";
        const method = e.request?.method || "GET";
        const url = e.request?.url || "";
        const ms = typeof e.time === "number" ? `${Math.round(e.time)}ms` : "";
        lines.push(`- \`${method}\` ${status} ${url} ${ms}`.trim());
      }
      lines.push("");
    }
    lines.push(`## Journal (${journal.length})`);
    lines.push("");
    for (const e of journal) {
      const summary = summarizeForExport(e);
      lines.push(`- **[${e.timestamp}]** \`${e.category}/${e.type}\` — ${summary}`);
    }
  } else {
    lines.push(`DevTools MCP Logger export`);
    lines.push(`Exported: ${stamp}`);
    lines.push(`Page: ${pageTitle}`);
    lines.push(`URL: ${pageUrl}`);
    lines.push(`HAR entries: ${har.log.entries.length}`);
    lines.push(`Journal events: ${journal.length}`);
    lines.push("");
    lines.push("--- Network ---");
    for (const e of har.log.entries) {
      lines.push(
        `${e.request?.method || "GET"} ${e.response?.status ?? "?"} ${e.request?.url || ""}`
      );
    }
    lines.push("");
    lines.push("--- Journal ---");
    for (const e of journal) {
      lines.push(`[${e.timestamp}] [${e.category}] ${e.type}: ${summarizeForExport(e)}`);
    }
  }

  const ext = format === "md" ? "md" : "txt";
  return {
    filename: `devtools-mcp-${stamp.replace(/[:.]/g, "-")}.${ext}`,
    mime: format === "md" ? "text/markdown" : "text/plain",
    content: lines.join("\n"),
    entryCount: journal.length + har.log.entries.length,
  };
}

async function downloadExport(tabId, format) {
  const result = buildExportText(tabId, format);
  if (format === "har" && result.entryCount === 0) {
    return {
      success: false,
      error: "No network requests recorded. Use Network or Both, then browse before exporting HAR.",
    };
  }
  if ((format === "md" || format === "txt") && result.entryCount === 0) {
    return { success: false, error: "Nothing to export. Record a session first." };
  }

  const blob = new Blob([result.content], { type: result.mime });
  const url = URL.createObjectURL(blob);
  try {
    const downloadId = await chrome.downloads.download({
      url,
      filename: result.filename,
      saveAs: true,
      conflictAction: "uniquify",
    });
    return {
      success: true,
      downloadId,
      filename: result.filename,
      entryCount: result.entryCount,
    };
  } catch (err) {
    // Fallback: return content only if small enough (< ~3MB)
    if (result.content.length < 3_000_000) {
      return { success: true, ...result, via: "message" };
    }
    return { success: false, error: err.message || "Download failed" };
  } finally {
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }, 60_000);
  }
}

function summarizeForExport(entry) {
  const d = entry.data || {};
  if (entry.category === "network") {
    if (entry.type === "request") return `${d.method || "GET"} ${d.url || ""}`;
    if (entry.type === "response") return `${d.status} ${d.url || ""}`;
    if (entry.type === "loading_failed") return `FAILED: ${d.errorText || ""}`;
  }
  if (entry.category === "console" || entry.category === "error") {
    return d.text || d.description || d.errorText || JSON.stringify(d);
  }
  if (entry.category === "dom" && entry.type === "frame_navigated") return d.url || "";
  try {
    return JSON.stringify(d).slice(0, 200);
  } catch {
    return "";
  }
}

async function ensureHostPermission(url) {
  try {
    const u = new URL(url);
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost") {
      return { granted: true };
    }
    const origin = `${u.protocol}//${u.host}/*`;
    const has = await chrome.permissions.contains({ origins: [origin] });
    if (has) return { granted: true };
    const granted = await chrome.permissions.request({ origins: [origin] });
    return { granted, origin };
  } catch (err) {
    return { granted: false, error: err.message };
  }
}

chrome.debugger.onEvent.addListener(onDebuggerEvent);

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId;
  if (activeSessions.has(tabId)) {
    snapshotCapture(tabId);
    flushEvents(tabId).then(() => {
      sendToMcpServer(`/session/${tabId}`, "DELETE");
      stopFlushTimer(tabId);
      activeSessions.delete(tabId);
      updateBadge(tabId, null);
    });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (activeSessions.has(tabId)) {
    snapshotCapture(tabId);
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
      mode: session.mode,
    });
  }
  if (changeInfo.title) session.pageTitle = changeInfo.title;
});

// Restore single last session + any live debugger attachments after SW restart
chrome.storage.local.get([LAST_SESSION_KEY]).then((stored) => {
  if (stored?.[LAST_SESSION_KEY]?.har || stored?.[LAST_SESSION_KEY]?.journal) {
    lastSession = stored[LAST_SESSION_KEY];
  }
});
restoreActiveSessionsFromDebugger().catch(() => {});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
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
    (async () => {
      let session = activeSessions.get(msg.tabId);
      if (!session) {
        try {
          const targets = await chrome.debugger.getTargets();
          const attached = targets.some((t) => t.tabId === msg.tabId && t.attached);
          if (attached) {
            await hydrateRestoredSession(msg.tabId);
            session = activeSessions.get(msg.tabId);
          }
        } catch {
          // ignore
        }
      }
      const journal = getJournal(msg.tabId);
      sendResponse({
        active: !!session,
        paused: !!session?.paused,
        mode: session?.mode || lastSession?.mode || null,
        harCount: getHarCount(msg.tabId),
        networkCount: getNetworkStat(msg.tabId),
        hasLastSession: !!lastSession && !session,
        lastSessionAt: lastSession?.stoppedAt || null,
        filterNoiseTraffic: settingsCache.filterNoiseTraffic !== false,
        mcpConfigured: isMcpConfigured(),
        tip: session
          ? "Interact with the page or reload to capture requests started after recording began."
          : null,
        stats: session
          ? {
              logs: journal.length,
              errors: journal.filter((e) => e.category === "error").length,
              network: getNetworkStat(msg.tabId),
              console: journal.filter((e) => e.category === "console").length,
              har: getHarCount(msg.tabId),
            }
          : lastSession?.stats || {
              logs: journal.length,
              errors: journal.filter((e) => e.category === "error").length,
              network: getNetworkStat(msg.tabId),
              console: journal.filter((e) => e.category === "console").length,
              har: getHarCount(msg.tabId),
            },
        version: EXTENSION_VERSION,
      });
    })();
    return true;
  }
  if (msg.action === "getJournal") {
    const session = activeSessions.get(msg.tabId);
    // For live UI polling, prefer lightweight stats — full journal only when asked
    if (msg.statsOnly) {
      const journal = getJournal(msg.tabId);
      sendResponse({
        active: !!session,
        paused: !!session?.paused,
        mode: session?.mode || lastSession?.mode || null,
        harCount: getHarCount(msg.tabId),
        networkCount: getNetworkStat(msg.tabId),
        hasLastSession: !!lastSession && !session,
        stats: {
          logs: journal.length,
          errors: journal.filter((e) => e.category === "error").length,
          network: getNetworkStat(msg.tabId),
          console: journal.filter((e) => e.category === "console").length,
        },
      });
      return false;
    }
    const journal = getJournal(msg.tabId);
    sendResponse({
      journal,
      active: !!session,
      paused: !!session?.paused,
      mode: session?.mode || lastSession?.mode || null,
      harCount: getHarCount(msg.tabId),
      networkCount: getNetworkStat(msg.tabId),
      hasLastSession: !!lastSession && !session,
    });
    return false;
  }
  if (msg.action === "getHar") {
    const har = buildHar(msg.tabId);
    sendResponse({
      har,
      entryCount: har.log.entries.length,
      active: activeSessions.has(msg.tabId),
      hasLastSession: !!lastSession,
    });
    return false;
  }
  if (msg.action === "export") {
    downloadExport(msg.tabId, msg.format || "har").then(sendResponse);
    return true;
  }
  if (msg.action === "clearHar" || msg.action === "clearLastSession") {
    const session = activeSessions.get(msg.tabId);
    if (session) {
      session.harEntries = [];
      session.harPending.clear();
      session.networkRequestIds.clear();
      session.journal = [];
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
      const saved = await saveSettings(next);
      sendResponse({ success: true, settings: saved });
    })();
    return true;
  }
});
