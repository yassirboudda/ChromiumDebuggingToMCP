/**
 * DevTools MCP Logger - Background Service Worker
 *
 * Modes: logs | network | both
 * Pause keeps debugger attached but skips new events.
 * HAR is built from Network CDP events (pending + finished).
 */

importScripts("idb-export.js");

const DEFAULT_SETTINGS = {
  mcpEnabled: false,
  mcpUrl: "",
  authType: "none", // none | bearer | basic | header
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
  /** Skip analytics / ads / trackers / static assets in HAR (default on) */
  filterNoiseTraffic: true,
};

const FLUSH_INTERVAL_MS = 1000;
const MAX_BATCH_SIZE = 50;
const MAX_HAR_ENTRIES = 2000;
const MAX_BODY_BYTES = 256 * 1024;
const EXTENSION_VERSION = "1.5.0";
const LAST_SESSION_KEY = "lastSession";
const ACTIVE_SESSIONS_KEY = "activeRecordings";
const LIVE_STATS_KEY = "liveStats";
const FOLLOW_STATE_KEY = "followRecording";
/** How long to wait for a replacement page after the recorded tab closes */
const FOLLOW_GRACE_MS = 120_000;

/** @type {Map<number, object>} */
const activeSessions = new Map();
/** Single saved capture after Stop (replaced on each new recording) */
let lastSession = null;
/**
 * Survives tab close / target_closed until the user clicks Stop.
 * When awaitingTab is true, the next eligible page is auto-attached.
 * @type {null | {
 *   mode: string,
 *   paused: boolean,
 *   startedAt: string,
 *   journal: any[],
 *   harEntries: any[],
 *   networkRequestIds: string[],
 *   pageCookies: any[],
 *   pageUrl: string,
 *   pageTitle: string,
 *   eventBuffer: any[],
 *   windowId: number|null,
 *   lastTabId: number|null,
 *   pendingTabIds: number[],
 *   awaitingTab: boolean,
 * }}
 */
let followState = null;
let followGraceTimer = null;

/** @type {typeof DEFAULT_SETTINGS} */
let settingsCache = { ...DEFAULT_SETTINGS };
const settingsReady = loadSettings().then((s) => {
  settingsCache = s;
  return s;
});

/** Domains/paths that are usually useless for agent automation HARs */
const NOISE_PATTERNS = [
  // Google Analytics / Ads / Tag Manager
  /google-analytics\.com/i,
  /analytics\.google\.com/i,
  /googletagmanager\.com/i,
  /googleadservices\.com/i,
  /googlesyndication\.com/i,
  /doubleclick\.net/i,
  /adservice\.google\./i,
  /pagead2\.googlesyndication/i,
  /google\.[a-z.]+\/pagead/i,
  /google\.[a-z.]+\/ads\//i,
  /\/g\/collect/i,
  /\/ads\/ga-audiences/i,
  /csp\.withgoogle\.com/i,
  /google\.com\/ccm\//i,

  // Meta / social pixels
  /facebook\.net/i,
  /facebook\.com\/tr/i,
  /facebook\.com\/privacy_sandbox/i,
  /connect\.facebook\.net/i,
  /twitter\.com\/i\/adsct/i,
  /ads-twitter\.com/i,
  /linkedin\.com\/px/i,
  /px\.ads\.linkedin/i,
  /snap\.licdn\.com/i,
  /bat\.bing\.com/i,
  /analytics\.tiktok\.com/i,

  // Session replay / product analytics
  /hotjar\.com/i,
  /static\.hotjar/i,
  /clarity\.ms/i,
  /mixpanel\.com/i,
  /segment\.(io|com)/i,
  /amplitude\.com/i,
  /fullstory\.com/i,
  /mouseflow\.com/i,
  /heap-api\.com/i,
  /heapanalytics\.com/i,
  /crazyegg\.com/i,
  /optimizely\.com/i,
  /yieldify\.com/i,
  /braze\.com/i,
  /intercom\.io/i,
  /intercomcdn\.com/i,

  // APM / RUM / error tracking
  /newrelic\.com/i,
  /nr-data\.net/i,
  /sentry\.io/i,
  /bugsnag\.com/i,
  /datadoghq\./i,
  /datadog-rum/i,
  /browser-intake-datadoghq/i,
  /\/api\/v2\/rum/i,
  /ddsource=browser/i,
  /pingdom\.net/i,
  /rum\.hlx\./i,
  /cloudflareinsights\.com/i,
  /static\.cloudflareinsights/i,
  /a\.nel\.cloudflare\.com/i,

  // Ad / affiliate / consent / podcast attribution
  /scorecardresearch\.com/i,
  /quantserve\.com/i,
  /outbrain\.com/i,
  /taboola\.com/i,
  /adsystem\.amazon/i,
  /adnxs\.com/i,
  /criteo\.com/i,
  /cdn\.cookielaw\.org/i,
  /onetrust\.com/i,
  /pdscrb\.com/i,
  /podscribe\.com/i,
  /branch\.io/i,
  /app\.link/i,
  /appsflyer\.com/i,
  /adjust\.com/i,
  /kochava\.com/i,
  /singular\.net/i,
  /mparticle\.com/i,
  /rudderlabs?\.com/i,
  /pendo\.io/i,
  /walkme\.com/i,
  /qualtrics\.com/i,

  // Indeed / first-party telemetry (keep apis.indeed.com GraphQL)
  /t\.indeed\.com\/signals/i,
  /\/signals\/gnav/i,
  /one-host-datadog-rum\.indeed\.com/i,
  /encserv\.indeed\.com\/sse\//i,

  // Generic beacons / pixels
  /\/beacon\//i,
  /\/pixel\./i,
  /\/__utm\.gif/i,
  /\/telemetry\//i,
  /\/client-event/i,
  /\/client_event/i,
];

/** Static frontend assets — dominate Indeed HARs, useless for CLI/API replay */
const STATIC_ASSET_RE =
  /\.(?:js|mjs|css|map|woff2?|ttf|eot|png|jpe?g|gif|svg|webp|ico|avif|po\.json)(?:\?|#|$)/i;
const STATIC_NAME_RE =
  /(?:^|\/)(?:remoteEntry|vendor|chunk|bundle|main|polyfill)[^/]*\.js(?:\?|#|$)/i;

function isNoiseUrl(url) {
  if (!url || typeof url !== "string") return false;
  if (url.startsWith("data:") || url.startsWith("blob:")) return true;
  if (NOISE_PATTERNS.some((re) => re.test(url))) return true;
  try {
    const u = new URL(url);
    // Never drop real API/GraphQL hosts
    if (/apis\.|\/graphql|\/api\//i.test(u.hostname + u.pathname)) {
      return false;
    }
    if (STATIC_ASSET_RE.test(u.pathname) || STATIC_NAME_RE.test(u.pathname)) {
      return true;
    }
  } catch {
    if (STATIC_ASSET_RE.test(url) || STATIC_NAME_RE.test(url)) return true;
  }
  return false;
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

  // MCP is opt-in only. Clear leftover localhost defaults from older builds.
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
  if (partial && ("mcpEnabled" in partial || "mcpUrl" in partial)) {
    next._userSetMcp = true;
  }
  if (!String(next.mcpUrl || "").trim()) next.mcpEnabled = false;
  await chrome.storage.local.set({ settings: next });
  settingsCache = next;
  return next;
}

function mcpBaseUrl(settings) {
  return String(settings.mcpUrl || "").replace(/\/$/, "");
}

function webhookUrl(kind, settings) {
  return String(settings[`${kind}Url`] || "").trim();
}

function isWebhookConfigured(kind, settings = settingsCache) {
  return !!(settings[`${kind}Enabled`] && webhookUrl(kind, settings));
}

function buildWebhookHeaders(kind, settings) {
  const headers = { "Content-Type": "application/json" };
  const headerName = String(settings[`${kind}HeaderName`] || "").trim();
  const headerValue = String(settings[`${kind}HeaderValue`] || "");
  if (headerName && headerValue) headers[headerName] = headerValue;
  return headers;
}

function hasAnyLiveOutput(settings = settingsCache) {
  return (
    isMcpConfigured(settings) ||
    isWebhookConfigured("hermes", settings) ||
    isWebhookConfigured("openclaw", settings)
  );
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

async function postToWebhook(kind, payload) {
  try {
    const settings = await loadSettings();
    if (!isWebhookConfigured(kind, settings)) return null;
    const resp = await fetch(webhookUrl(kind, settings), {
      method: "POST",
      headers: buildWebhookHeaders(kind, settings),
      body: JSON.stringify({
        source: "DevTools MCP Logger",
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
    console.warn(`[DevTools MCP Logger] ${kind} webhook failed:`, err.message);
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
  if (!hasAnyLiveOutput()) {
    session.eventBuffer.length = 0;
    return;
  }

  const events = session.eventBuffer.splice(0, MAX_BATCH_SIZE);
  const meta = {
    kind: "events",
    tabId: String(tabId),
    pageUrl: session.pageUrl || "",
    pageTitle: session.pageTitle || "",
    mode: session.mode,
    events,
  };
  await Promise.allSettled([
    sendToMcpServer("/events", "POST", {
      tabId: String(tabId),
      events,
    }),
    postToWebhook("hermes", meta),
    postToWebhook("openclaw", meta),
  ]);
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
  schedulePublishStats(tabId);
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
    pageCookies: [],
    startedAt: new Date().toISOString(),
    pageUrl: "",
    pageTitle: "",
    ...extras,
  };
}

let persistTimer = null;
let statsTimer = null;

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
    for (const id of activeSessions.keys()) publishLiveStats(id);
  }, 400);
}

function publishLiveStats(tabId) {
  const session = activeSessions.get(tabId);
  if (!session) return;
  const journal = session.journal || [];
  const harCount = buildHar(tabId).log.entries.length;
  const payload = {
    tabId,
    active: true,
    paused: !!session.paused,
    mode: session.mode,
    harCount,
    networkCount: getNetworkStat(tabId),
    logs: journal.length,
    errors: journal.filter((e) => e.category === "error").length,
    console: journal.filter((e) => e.category === "console").length,
    ts: Date.now(),
  };
  chrome.storage.local.set({ [LIVE_STATS_KEY]: payload }).catch(() => {});
}

async function persistActiveSessions() {
  const dump = {};
  for (const [tabId, s] of activeSessions.entries()) {
    // Persist compact HAR (headers+cookies, no bodies) + slim journal
    const pending = [...s.harPending.values()]
      .filter((e) => e.request?.url)
      .map((e) => {
        const har = toHarEntry(e);
        if (har.response?.content) {
          delete har.response.content.text;
          delete har.response.content.encoding;
        }
        return har;
      });
    const finished = (s.harEntries || []).slice(-MAX_HAR_ENTRIES).map((e) => {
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
    });
    dump[String(tabId)] = {
      mode: s.mode,
      paused: !!s.paused,
      startedAt: s.startedAt,
      pageUrl: s.pageUrl,
      pageTitle: s.pageTitle,
      pageCookies: s.pageCookies || [],
      journal: compactJournalForStorage(s.journal || []).slice(-1500),
      harEntries: [...finished, ...pending].slice(-MAX_HAR_ENTRIES),
      networkIds: [...(s.networkRequestIds || [])].slice(-MAX_HAR_ENTRIES),
    };
  }
  try {
    await chrome.storage.session.set({ [ACTIVE_SESSIONS_KEY]: dump });
  } catch (err) {
    console.warn("[DevTools MCP Logger] persist failed:", err?.message || err);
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
    if (saved.pageCookies) session.pageCookies = saved.pageCookies;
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

function headerValue(headersArr, name) {
  const n = name.toLowerCase();
  const hit = (headersArr || []).find((h) => String(h.name).toLowerCase() === n);
  return hit ? String(hit.value) : "";
}

/** Parse Cookie request header into HAR cookie objects */
function cookiesFromCookieHeader(headersArr) {
  const raw = headerValue(headersArr, "Cookie");
  if (!raw) return [];
  return raw
    .split(";")
    .map((part) => {
      const idx = part.indexOf("=");
      if (idx === -1) return null;
      return {
        name: part.slice(0, idx).trim(),
        value: part.slice(idx + 1).trim(),
      };
    })
    .filter(Boolean);
}

/** Parse Set-Cookie response headers */
function cookiesFromSetCookie(headersArr) {
  const out = [];
  for (const h of headersArr || []) {
    if (String(h.name).toLowerCase() !== "set-cookie") continue;
    const raw = String(h.value || "");
    const first = raw.split(";")[0];
    const idx = first.indexOf("=");
    if (idx === -1) continue;
    out.push({
      name: first.slice(0, idx).trim(),
      value: first.slice(idx + 1).trim(),
    });
  }
  return out;
}

function mergeHeaders(baseArr, extraArr) {
  const map = new Map();
  for (const h of [...(baseArr || []), ...(extraArr || [])]) {
    if (!h?.name) continue;
    map.set(String(h.name).toLowerCase(), { name: h.name, value: String(h.value ?? "") });
  }
  return [...map.values()];
}

function applyCookiesToEntry(entry) {
  entry.request.cookies = cookiesFromCookieHeader(entry.request.headers);
  const fromSet = cookiesFromSetCookie(entry.response.headers);
  if (fromSet.length) entry.response.cookies = fromSet;
}

async function refreshPageCookies(tabId) {
  const session = activeSessions.get(tabId);
  if (!session) return;
  try {
    const urls = [];
    if (session.pageUrl) urls.push(session.pageUrl);
    const result = await chrome.debugger.sendCommand(
      { tabId },
      "Network.getCookies",
      urls.length ? { urls } : {}
    );
    session.pageCookies = (result?.cookies || []).map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: c.expires,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite,
    }));
  } catch {
    // ignore — cookies still available from Cookie headers on each request
  }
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
  applyCookiesToEntry(entry);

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
    if (followState?.harEntries) {
      return {
        log: {
          version: "1.2",
          creator: { name: "DevTools MCP Logger", version: EXTENSION_VERSION },
          pages: [
            {
              startedDateTime: followState.startedAt || new Date().toISOString(),
              id: "page_1",
              title: followState.pageTitle || "DevTools MCP Logger capture",
              pageTimings: { onContentLoad: -1, onLoad: -1 },
              _url: followState.pageUrl || "",
            },
          ],
          entries: [...followState.harEntries],
          _pageCookies: followState.pageCookies || [],
        },
      };
    }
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
      _pageCookies: session.pageCookies || [],
    },
  };
}

function getJournal(tabId) {
  const session = activeSessions.get(tabId);
  if (session) return session.journal || [];
  if (followState?.journal) return followState.journal;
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
  if (followState) {
    return new Set(followState.networkRequestIds || []).size || (followState.harEntries || []).length;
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
  return list.slice(-1500).map((e) => {
    const data = e.data || {};
    const slim = { ...data };
    // Keep headers/cookies — required for agent/CLI exports after SW restart
    if (Array.isArray(slim.headers) && slim.headers.length > 80) {
      slim.headers = slim.headers.slice(0, 80);
      slim.headersTruncated = true;
    }
    if (Array.isArray(slim.stackTrace) && slim.stackTrace.length > 8) {
      slim.stackTrace = slim.stackTrace.slice(0, 8);
    }
    if (typeof slim.postData === "string" && slim.postData.length > 4000) {
      slim.postData = slim.postData.slice(0, 4000) + "…";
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
    entry.request.cookies = cookiesFromCookieHeader(entry.request.headers);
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
    schedulePublishStats(tabId);

    recordEvent(tabId, "network", "request", {
      requestId: params.requestId,
      url: req.url,
      method: req.method,
      type: params.type,
      timestamp: params.timestamp,
      headers: entry.request.headers,
      cookies: entry.request.cookies,
      postData: req.postData ? String(req.postData).slice(0, 8000) : undefined,
    });
  } else if (method === "Network.requestWillBeSentExtraInfo") {
    const entry = session.harPending.get(params.requestId);
    if (!entry) return;
    const extraHeaders = headersToArray(params.headers);
    entry.request.headers = mergeHeaders(entry.request.headers, extraHeaders);
    if (params.associatedCookies?.length) {
      entry.request.cookies = params.associatedCookies
        .filter((c) => c.cookie)
        .map((c) => ({
          name: c.cookie.name,
          value: c.cookie.value,
          domain: c.cookie.domain,
          path: c.cookie.path,
          httpOnly: c.cookie.httpOnly,
          secure: c.cookie.secure,
          sameSite: c.cookie.sameSite,
        }));
    } else {
      entry.request.cookies = cookiesFromCookieHeader(entry.request.headers);
    }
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
    entry.response.cookies = cookiesFromSetCookie(entry.response.headers);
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
    schedulePublishStats(tabId);

    recordEvent(tabId, "network", "response", {
      requestId: params.requestId,
      url: res.url,
      status: res.status,
      statusText: res.statusText,
      mimeType: res.mimeType,
      headers: entry.response.headers,
      cookies: entry.response.cookies,
    });
  } else if (method === "Network.responseReceivedExtraInfo") {
    const entry = session.harPending.get(params.requestId);
    if (!entry) return;
    const extraHeaders = headersToArray(params.headers);
    entry.response.headers = mergeHeaders(entry.response.headers, extraHeaders);
    entry.response.cookies = cookiesFromSetCookie(entry.response.headers);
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

function isRecordableUrl(url) {
  if (!url || typeof url !== "string") return false;
  if (
    url.startsWith("chrome://") ||
    url.startsWith("chrome-extension://") ||
    url.startsWith("devtools://") ||
    url.startsWith("edge://") ||
    url.startsWith("about:") ||
    url.startsWith("chrome-search://") ||
    url === "about:blank"
  ) {
    return false;
  }
  return /^https?:/i.test(url) || url.startsWith("file:");
}

function clearFollowGraceTimer() {
  if (followGraceTimer) {
    clearTimeout(followGraceTimer);
    followGraceTimer = null;
  }
}

function clearFollowState() {
  clearFollowGraceTimer();
  followState = null;
  chrome.storage.session.remove(FOLLOW_STATE_KEY).catch(() => {});
}

function serializeFollowState() {
  if (!followState) return null;
  return {
    ...followState,
    pendingTabIds: [...(followState.pendingTabIds || [])],
    networkRequestIds: [...(followState.networkRequestIds || [])],
  };
}

async function persistFollowState() {
  if (!followState) {
    await chrome.storage.session.remove(FOLLOW_STATE_KEY).catch(() => {});
    return;
  }
  await chrome.storage.session
    .set({ [FOLLOW_STATE_KEY]: serializeFollowState() })
    .catch(() => {});
}

function publishFollowAwaitingStats() {
  if (!followState) return;
  const journal = followState.journal || [];
  chrome.storage.local
    .set({
      [LIVE_STATS_KEY]: {
        tabId: followState.lastTabId,
        active: true,
        following: true,
        awaitingTab: true,
        paused: !!followState.paused,
        mode: followState.mode,
        harCount: (followState.harEntries || []).length,
        networkCount: new Set(followState.networkRequestIds || []).size,
        logs: journal.length,
        errors: journal.filter((e) => e.category === "error").length,
        console: journal.filter((e) => e.category === "console").length,
        tip: "Page closed — waiting for the next page to continue recording…",
        ts: Date.now(),
      },
    })
    .catch(() => {});
}

function startFollowGraceTimer() {
  clearFollowGraceTimer();
  followGraceTimer = setTimeout(() => {
    followGraceTimer = null;
    if (!followState?.awaitingTab) return;
    // Still no replacement page — keep waiting until manual Stop, but refresh tip.
    publishFollowAwaitingStats();
    persistFollowState();
  }, FOLLOW_GRACE_MS);
}

/**
 * Park an in-progress session after the tab/target disappears.
 * Recording continues when a replacement page opens (until Stop).
 */
async function parkSessionForFollow(tabId, reason = "tab_closed") {
  const session = activeSessions.get(tabId);
  if (!session) return false;

  stopFlushTimer(tabId);
  try {
    await flushEvents(tabId);
  } catch {
    // ignore
  }

  let windowId = followState?.windowId ?? null;
  try {
    const tab = await chrome.tabs.get(tabId);
    windowId = tab.windowId;
  } catch {
    // tab already gone
  }

  // Finalize any pending HAR entries without bodies
  for (const requestId of [...session.harPending.keys()]) {
    try {
      finalizeHarEntry(session, requestId);
    } catch {
      session.harPending.delete(requestId);
    }
  }

  followState = {
    mode: session.mode || "both",
    paused: !!session.paused,
    startedAt: session.startedAt || new Date().toISOString(),
    journal: [...(session.journal || [])],
    harEntries: [...(session.harEntries || [])],
    networkRequestIds: [...(session.networkRequestIds || [])],
    pageCookies: [...(session.pageCookies || [])],
    pageUrl: session.pageUrl || "",
    pageTitle: session.pageTitle || "",
    eventBuffer: [...(session.eventBuffer || [])],
    windowId,
    lastTabId: tabId,
    pendingTabIds: [...(followState?.pendingTabIds || [])],
    awaitingTab: true,
    reason,
  };

  followState.journal.push({
    timestamp: new Date().toISOString(),
    type: "info",
    category: "console",
    data: {
      text: `Page closed (${reason}) — recording continues on the next page until you click Stop.`,
      level: "info",
    },
  });

  activeSessions.delete(tabId);
  updateBadge(tabId, null);
  await clearActiveRecordingsStore();
  publishFollowAwaitingStats();
  await persistFollowState();
  startFollowGraceTimer();
  return true;
}

async function continueRecordingOnTab(tabId, { force = false } = {}) {
  if (!followState) return { success: false, error: "No follow session" };
  if (activeSessions.has(tabId)) {
    followState.awaitingTab = false;
    await persistFollowState();
    return { success: true, mode: activeSessions.get(tabId).mode, continued: true };
  }

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (err) {
    return { success: false, error: err.message };
  }

  if (!force && !isRecordableUrl(tab.url || "")) {
    // Remember this tab and retry when it navigates to http(s)
    if (!followState.pendingTabIds.includes(tabId)) {
      followState.pendingTabIds.push(tabId);
      await persistFollowState();
    }
    return { success: false, error: "Waiting for a recordable URL", pending: true };
  }

  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (err) {
    if (!/already attached/i.test(err.message || "")) {
      return { success: false, error: err.message };
    }
  }

  const session = createEmptySession(followState.mode || "both", {
    paused: !!followState.paused,
    startedAt: followState.startedAt || new Date().toISOString(),
    pageUrl: tab.url || followState.pageUrl || "",
    pageTitle: tab.title || followState.pageTitle || "",
    journal: [...(followState.journal || [])],
    harEntries: [...(followState.harEntries || [])],
    pageCookies: [...(followState.pageCookies || [])],
    eventBuffer: [...(followState.eventBuffer || [])],
  });
  for (const id of followState.networkRequestIds || []) {
    session.networkRequestIds.add(id);
  }

  activeSessions.set(tabId, session);
  followState.awaitingTab = false;
  followState.lastTabId = tabId;
  followState.windowId = tab.windowId;
  followState.pageUrl = session.pageUrl;
  followState.pageTitle = session.pageTitle;
  followState.pendingTabIds = (followState.pendingTabIds || []).filter((id) => id !== tabId);
  clearFollowGraceTimer();

  await enableDomains(tabId, session.mode);
  await refreshPageCookies(tabId);
  await persistActiveSessions();
  await persistFollowState();
  publishLiveStats(tabId);
  startFlushTimer(tabId);
  updateBadge(tabId, session);

  recordEvent(tabId, "console", "info", {
    text: `Continued recording on new page: ${session.pageUrl || "(unknown URL)"}`,
    level: "info",
  });

  return { success: true, mode: session.mode, continued: true };
}

async function tryFollowNewTab(tabId, meta = {}) {
  if (!followState?.awaitingTab && !(followState?.pendingTabIds || []).includes(tabId)) {
    // Also continue if we have followState but no active attachment at all
    if (!followState || activeSessions.size > 0) return;
  }
  if (!followState) return;

  // Prefer tabs opened by the recorded tab, or in the same window.
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return;
  }

  const openedByRecorded =
    meta.openerTabId != null &&
    (meta.openerTabId === followState.lastTabId ||
      followState.pendingTabIds?.includes(meta.openerTabId));
  const sameWindow =
    followState.windowId == null || tab.windowId === followState.windowId;
  const wasPending = (followState.pendingTabIds || []).includes(tabId);

  if (!openedByRecorded && !sameWindow && !wasPending && !followState.awaitingTab) {
    return;
  }

  // If awaiting any replacement page, accept same-window tabs / opener chain.
  if (followState.awaitingTab && !openedByRecorded && !sameWindow && !wasPending) {
    return;
  }

  await continueRecordingOnTab(tabId);
}

async function finalizeFollowStop() {
  if (!followState) {
    return {
      success: true,
      saved: !!lastSession,
      harCount: lastSession?.har?.log?.entries?.length || 0,
      stats: lastSession?.stats || null,
    };
  }

  // Build a synthetic capture from parked follow data
  const fakeTabId = followState.lastTabId || -1;
  const session = createEmptySession(followState.mode || "both", {
    startedAt: followState.startedAt,
    pageUrl: followState.pageUrl,
    pageTitle: followState.pageTitle,
    journal: [...(followState.journal || [])],
    harEntries: [...(followState.harEntries || [])],
    pageCookies: [...(followState.pageCookies || [])],
    eventBuffer: [...(followState.eventBuffer || [])],
  });
  for (const id of followState.networkRequestIds || []) {
    session.networkRequestIds.add(id);
  }
  activeSessions.set(fakeTabId, session);
  const capture = snapshotCapture(fakeTabId);
  activeSessions.delete(fakeTabId);
  clearFollowState();
  await clearActiveRecordingsStore();
  chrome.storage.local
    .set({
      [LIVE_STATS_KEY]: {
        tabId: fakeTabId,
        active: false,
        hasLastSession: true,
        harCount: capture.har?.log?.entries?.length || 0,
        networkCount: capture.stats?.network || 0,
        logs: capture.stats?.logs || 0,
        errors: capture.stats?.errors || 0,
        console: capture.stats?.console || 0,
        ts: Date.now(),
      },
    })
    .catch(() => {});
  return {
    success: true,
    saved: true,
    harCount: capture.har?.log?.entries?.length || 0,
    stats: capture.stats,
    mode: capture.mode,
  };
}

async function attachToTab(tabId, mode = "both") {
  if (!["logs", "network", "both"].includes(mode)) {
    return { success: false, error: "Invalid mode" };
  }
  if (activeSessions.has(tabId)) {
    return { success: false, error: "Already recording on this tab" };
  }

  // New recording replaces any previous saved session / follow state
  lastSession = null;
  clearFollowState();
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
  await refreshPageCookies(tabId);
  await persistActiveSessions();
  publishLiveStats(tabId);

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
  await Promise.allSettled([
    postToWebhook("hermes", {
      kind: "meta",
      tabId: String(tabId),
      pageUrl,
      pageTitle,
      mode,
    }),
    postToWebhook("openclaw", {
      kind: "meta",
      tabId: String(tabId),
      pageUrl,
      pageTitle,
      mode,
    }),
  ]);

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
  // Stop while waiting for a replacement page (no live debugger tab)
  if (!activeSessions.has(tabId) && followState) {
    // If another tab still holds the session, stop that instead
    if (activeSessions.size > 0) {
      const [otherId] = activeSessions.keys();
      clearFollowState();
      return detachFromTab(otherId);
    }
    return finalizeFollowStop();
  }

  const session = activeSessions.get(tabId);
  if (!session) {
    return {
      success: true,
      saved: !!lastSession,
      harCount: lastSession?.har?.log?.entries?.length || 0,
      stats: lastSession?.stats || null,
    };
  }

  clearFollowState();

  const capture = snapshotCapture(tabId);
  stopFlushTimer(tabId);
  await flushEvents(tabId);
  await sendToMcpServer(`/session/${tabId}`, "DELETE");
  await Promise.allSettled([
    postToWebhook("hermes", {
      kind: "session",
      tabId: String(tabId),
      capture,
    }),
    postToWebhook("openclaw", {
      kind: "session",
      tabId: String(tabId),
      capture,
    }),
  ]);

  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Tab might already be closed
  }

  activeSessions.delete(tabId);
  updateBadge(tabId, null);
  await clearActiveRecordingsStore();
  chrome.storage.local
    .set({
      [LIVE_STATS_KEY]: {
        tabId,
        active: false,
        hasLastSession: true,
        harCount: capture.har?.log?.entries?.length || 0,
        networkCount: capture.stats?.network || 0,
        logs: capture.stats?.logs || 0,
        errors: capture.stats?.errors || 0,
        console: capture.stats?.console || 0,
        ts: Date.now(),
      },
    })
    .catch(() => {});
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
  if (!session) {
    if (followState) {
      followState.paused = !!paused;
      persistFollowState();
      publishFollowAwaitingStats();
      return { success: true, paused: followState.paused, mode: followState.mode, active: true, following: true };
    }
    return { success: false, error: "Not recording", paused: false };
  }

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

  if (followState) followState.paused = session.paused;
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
  const pageCookies = session?.pageCookies || har.log._pageCookies || lastSession?.har?.log?._pageCookies || [];
  const stamp = new Date().toISOString();

  if (format === "har") {
    const clean = JSON.parse(JSON.stringify(har));
    for (const e of clean.log.entries || []) {
      delete e._requestId;
      // Ensure cookies arrays exist for agent tooling
      if (e.request && !e.request.cookies) {
        e.request.cookies = cookiesFromCookieHeader(e.request.headers || []);
      }
      if (e.response && !e.response.cookies) {
        e.response.cookies = cookiesFromSetCookie(e.response.headers || []);
      }
    }
    if (!clean.log._pageCookies) clean.log._pageCookies = pageCookies;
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
    lines.push(`## Page cookies (${pageCookies.length})`);
    lines.push("");
    lines.push("```");
    lines.push(fmtCookies(pageCookies).replace(/^ {2}/gm, "") || "(none)");
    lines.push("```");
    lines.push("");
    if (har.log.entries.length) {
      lines.push(`## Network requests (${har.log.entries.length})`);
      lines.push("");
      har.log.entries.forEach((e, i) => {
        const status = e.response?.status ?? "?";
        const method = e.request?.method || "GET";
        const url = e.request?.url || "";
        lines.push(`### ${i + 1}. \`${method}\` ${status} ${url}`);
        lines.push("");
        lines.push("**Request headers**");
        lines.push("```");
        lines.push(fmtHeaders(e.request?.headers).replace(/^ {2}/gm, ""));
        lines.push("```");
        lines.push("");
        lines.push("**Request cookies**");
        lines.push("```");
        lines.push(fmtCookies(e.request?.cookies).replace(/^ {2}/gm, ""));
        lines.push("```");
        if (e.request?.postData?.text) {
          lines.push("");
          lines.push("**Request body**");
          lines.push("```");
          lines.push(String(e.request.postData.text).slice(0, 8000));
          lines.push("```");
        }
        lines.push("");
        lines.push("**Response headers**");
        lines.push("```");
        lines.push(fmtHeaders(e.response?.headers).replace(/^ {2}/gm, ""));
        lines.push("```");
        lines.push("");
      });
    }
    lines.push(`## Journal (${journal.length})`);
    lines.push("");
    for (const e of journal) {
      lines.push(`- **[${e.timestamp}]** \`${e.category}/${e.type}\` — ${summarizeForExport(e)}`);
    }
  } else {
    lines.push(`DevTools MCP Logger export`);
    lines.push(`Exported: ${stamp}`);
    lines.push(`Page: ${pageTitle}`);
    lines.push(`URL: ${pageUrl}`);
    lines.push(`HAR entries: ${har.log.entries.length}`);
    lines.push(`Journal events: ${journal.length}`);
    lines.push("");
    lines.push("=== PAGE COOKIES ===");
    lines.push(fmtCookies(pageCookies).replace(/^ {2}/gm, "") || "(none)");
    lines.push("");
    lines.push("=== NETWORK ===");
    har.log.entries.forEach((e, i) => {
      lines.push("");
      lines.push(`--- #${i + 1} ${e.request?.method || "GET"} ${e.response?.status ?? "?"} ${e.request?.url || ""}`);
      lines.push("Request headers:");
      lines.push(fmtHeaders(e.request?.headers).replace(/^ {2}/gm, ""));
      lines.push("Request cookies:");
      lines.push(fmtCookies(e.request?.cookies).replace(/^ {2}/gm, ""));
      if (e.request?.postData?.text) {
        lines.push("Request body:");
        lines.push(String(e.request.postData.text).slice(0, 8000));
      }
      lines.push("Response headers:");
      lines.push(fmtHeaders(e.response?.headers).replace(/^ {2}/gm, ""));
    });
    lines.push("");
    lines.push("=== JOURNAL ===");
    for (const e of journal) {
      lines.push(`[${e.timestamp}] [${e.category}] ${e.type}: ${summarizeForExport(e)}`);
    }
  }

  const ext = format === "md" ? "md" : "txt";
  return {
    filename: `devtools-mcp-${stamp.replace(/[:.]/g, "-")}.${ext}`,
    mime: format === "md" ? "text/markdown" : "text/plain",
    content: lines.join("\n"),
    entryCount: Math.max(journal.length, har.log.entries.length),
  };
}

async function prepareExport(tabId, format) {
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
  if (!activeSessions.has(tabId)) return;

  // User dismissed the debugger banner → treat as Stop
  if (reason === "canceled_by_user") {
    detachFromTab(tabId).catch(() => {});
    return;
  }

  // target_closed / replaced_with_devtools / etc. → keep recording & follow next page
  parkSessionForFollow(tabId, reason || "detached").catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (activeSessions.has(tabId)) {
    parkSessionForFollow(tabId, "tab_closed").catch(() => {});
    return;
  }
  if (followState?.pendingTabIds?.includes(tabId)) {
    followState.pendingTabIds = followState.pendingTabIds.filter((id) => id !== tabId);
    persistFollowState();
  }
});

chrome.tabs.onCreated.addListener((tab) => {
  if (!followState) return;
  if (tab.id == null) return;
  // Queue immediately; URL may still be empty/about:blank
  if (!followState.pendingTabIds.includes(tab.id)) {
    followState.pendingTabIds.push(tab.id);
  }
  persistFollowState();
  tryFollowNewTab(tab.id, { openerTabId: tab.openerTabId }).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // Continue follow onto a newly navigated / completed page
  if (followState && (followState.awaitingTab || followState.pendingTabIds?.includes(tabId))) {
    if (changeInfo.status === "loading" || changeInfo.status === "complete" || changeInfo.url) {
      if (isRecordableUrl(changeInfo.url || tab?.url || "")) {
        continueRecordingOnTab(tabId).catch(() => {});
      }
    }
  }

  if (!activeSessions.has(tabId)) return;
  const session = activeSessions.get(tabId);
  if (changeInfo.url) {
    session.pageUrl = changeInfo.url;
    if (followState) followState.pageUrl = changeInfo.url;
    sendToMcpServer("/meta", "POST", {
      tabId: String(tabId),
      url: changeInfo.url,
      title: changeInfo.title || session.pageTitle || "",
      mode: session.mode,
    });
  }
  if (changeInfo.title) {
    session.pageTitle = changeInfo.title;
    if (followState) followState.pageTitle = changeInfo.title;
  }
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  if (!followState?.awaitingTab) return;
  // User landed on a replacement tab — attach if recordable
  continueRecordingOnTab(activeInfo.tabId).catch(() => {});
});

// Restore single last session + any live debugger attachments after SW restart
chrome.storage.local.get([LAST_SESSION_KEY]).then((stored) => {
  if (stored?.[LAST_SESSION_KEY]?.har || stored?.[LAST_SESSION_KEY]?.journal) {
    lastSession = stored[LAST_SESSION_KEY];
  }
});
chrome.storage.session.get(FOLLOW_STATE_KEY).then((stored) => {
  if (stored?.[FOLLOW_STATE_KEY]) {
    followState = stored[FOLLOW_STATE_KEY];
    if (followState.awaitingTab) {
      publishFollowAwaitingStats();
      startFollowGraceTimer();
    }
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

      // If a follow-recording is waiting / parked, attach to the current page
      if (!session && followState) {
        const cont = await continueRecordingOnTab(msg.tabId);
        if (cont?.success) session = activeSessions.get(msg.tabId);
      }

      const following = !!followState && (!!session || !!followState.awaitingTab);
      const journal = getJournal(msg.tabId);
      sendResponse({
        active: !!session || (!!followState && followState.awaitingTab),
        following,
        awaitingTab: !!followState?.awaitingTab && !session,
        paused: !!(session?.paused ?? followState?.paused),
        mode: session?.mode || followState?.mode || lastSession?.mode || null,
        harCount: getHarCount(msg.tabId),
        networkCount: getNetworkStat(msg.tabId),
        hasLastSession: !!lastSession && !session && !followState,
        lastSessionAt: lastSession?.stoppedAt || null,
        filterNoiseTraffic: settingsCache.filterNoiseTraffic !== false,
        mcpConfigured: isMcpConfigured(),
        tip: followState?.awaitingTab && !session
          ? "Page closed — waiting for the next page to continue recording. Click Stop when finished."
          : session
            ? "Recording continues across page closes until you click Stop."
            : null,
        stats: session || followState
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
    prepareExport(msg.tabId, msg.format || "har")
      .then((result) => {
        chrome.storage.local.set({ lastExportResult: { ...result, ts: Date.now() } });
        sendResponse(result);
      })
      .catch((err) => {
        const fail = { success: false, error: err.message || String(err), ts: Date.now() };
        chrome.storage.local.set({ lastExportResult: fail });
        sendResponse(fail);
      });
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
