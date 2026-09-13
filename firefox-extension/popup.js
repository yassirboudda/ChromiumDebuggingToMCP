/**
 * DevTools MCP Logger - Popup (Firefox)
 */
const chrome = typeof browser !== "undefined" ? browser : globalThis.chrome;

let currentTabId = null;
let isActive = false;
let isPaused = false;
let currentMode = null;
let hasLastSession = false;
let statsInterval = null;

function downloadBlob(filename, mime, content) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function modeLabel(mode) {
  if (mode === "logs") return "Logs + actions";
  if (mode === "network") return "Network + actions";
  if (mode === "both") return "Logs + Network + actions";
  return mode || "";
}

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ success: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(resp ?? { success: false, error: "No response from extension" });
    });
  });
}

document.addEventListener("DOMContentLoaded", async () => {
  const idleControls = document.getElementById("idle-controls");
  const activeControls = document.getElementById("active-controls");
  const pauseBtn = document.getElementById("pause-btn");
  const pauseText = document.getElementById("pause-text");
  const stopBtn = document.getElementById("stop-btn");
  const journalBtn = document.getElementById("journal-btn");
  const exportBtn = document.getElementById("export-btn");
  const exportMenu = document.getElementById("export-menu");
  const harCount = document.getElementById("har-count");
  const tabUrlEl = document.getElementById("tab-url");
  const sessionLabel = document.getElementById("session-label");
  const lastSessionBanner = document.getElementById("last-session-banner");
  const statsEl = document.getElementById("stats");
  const serverStatus = document.getElementById("server-status");
  const serverWarning = document.getElementById("server-warning");
  const recordTip = document.getElementById("record-tip");
  const settingsBtn = document.getElementById("settings-btn");
  const settingsPanel = document.getElementById("settings-panel");
  const settingsMsg = document.getElementById("settings-msg");
  const modeButtons = [...document.querySelectorAll("[data-mode]")];

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) {
    tabUrlEl.textContent = "No active tab";
    return;
  }
  currentTabId = tab.id;
  tabUrlEl.textContent = tab.url || "unknown";

  await loadSettingsIntoForm();
  await refreshMcpStatus();

  // Prefer storage-backed live stats (survives SW restarts / port closes)
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes.liveStats) return;
    const s = changes.liveStats.newValue;
    if (!s) return;
    // Accept stats for this tab, or follow-recording while awaiting a replacement page
    if (s.tabId != null && s.tabId !== currentTabId && !s.following && !s.awaitingTab) return;
    applyLiveStats(s);
  });
  chrome.storage.local.get("liveStats").then((stored) => {
    if (stored.liveStats?.tabId === currentTabId || stored.liveStats?.active) {
      applyLiveStats(stored.liveStats);
    }
  });

  const status = await send({ action: "getStatus", tabId: currentTabId });
  applyStatus(status);
  modeButtons.forEach((b) => {
    b.disabled = false;
  });

  modeButtons.forEach((btn) => {
    btn.addEventListener("click", async () => {
      const mode = btn.dataset.mode;
      modeButtons.forEach((b) => {
        b.disabled = true;
      });
      const resp = await send({ action: "activate", tabId: currentTabId, mode });
      if (resp?.success) {
        setActiveState(true, mode, false);
        hasLastSession = false;
        updateLastSessionBanner();
        if (recordTip) recordTip.classList.remove("hidden");
      } else {
        alert("Failed to activate: " + (resp?.error || "Unknown error"));
      }
      modeButtons.forEach((b) => {
        b.disabled = false;
      });
    });
  });

  pauseBtn.addEventListener("click", async () => {
    const nextPaused = !isPaused;
    // Optimistic UI so the button always reflects intent immediately
    setPausedUi(nextPaused, currentMode);
    pauseBtn.disabled = true;
    const action = nextPaused ? "pause" : "resume";
    const resp = await send({ action, tabId: currentTabId });
    pauseBtn.disabled = false;
    if (!resp?.success) {
      // Revert
      setPausedUi(!nextPaused, currentMode);
      alert(resp?.error || "Could not pause/resume");
      return;
    }
    setPausedUi(!!resp.paused, resp.mode || currentMode);
  });

  stopBtn.addEventListener("click", async () => {
    stopBtn.disabled = true;
    const resp = await send({ action: "stop", tabId: currentTabId });
    stopBtn.disabled = false;
    hasLastSession = !!resp?.saved || (resp?.harCount || 0) > 0 || !!(resp?.stats?.logs);
    setActiveState(false);
    if (resp?.stats) applyStats(resp.stats);
    updateHarCount(resp?.harCount || resp?.stats?.har || 0);
    updateLastSessionBanner();
    startIdleLastSessionPolling();
  });

  journalBtn.addEventListener("click", () => {
    chrome.windows.create({
      url: chrome.runtime.getURL(`journal.html?tabId=${currentTabId}`),
      type: "popup",
      width: 860,
      height: 640,
    });
  });

  exportBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    exportMenu.classList.toggle("hidden");
  });

  document.addEventListener("click", () => {
    exportMenu.classList.add("hidden");
  });

  exportMenu.addEventListener("click", async (e) => {
    e.stopPropagation();
    const btn = e.target.closest("button[data-format]");
    if (!btn) return;
    exportMenu.classList.add("hidden");
    const format = btn.dataset.format;
    exportBtn.disabled = true;
    try {
      const resp = await send({ action: "export", tabId: currentTabId, format });
      if (!resp?.success) {
        alert(resp?.error || "Export failed");
        return;
      }
      if (!resp.exportId) {
        alert("Export prepared but no file id returned");
        return;
      }
      const saved = await downloadExportFromIdb(resp.exportId);
      // optional toast via alert only on tiny success — keep quiet
      console.info("[DevTools MCP Logger] exported", saved);
    } catch (err) {
      alert(err?.message || "Export failed");
    } finally {
      exportBtn.disabled = false;
    }
  });

  settingsBtn.addEventListener("click", () => {
    settingsPanel.classList.toggle("hidden");
  });

  document.getElementById("auth-type").addEventListener("change", syncAuthFields);
  document.getElementById("mcp-enabled").addEventListener("change", syncMcpFields);
  document.getElementById("hermes-enabled").addEventListener("change", syncBridgeFields);
  document.getElementById("openclaw-enabled").addEventListener("change", syncBridgeFields);

  document.getElementById("settings-save").addEventListener("click", async () => {
    settingsMsg.textContent = "Saving…";
    settingsMsg.classList.remove("error");
    const resp = await send({ action: "saveSettings", settings: readSettingsFromForm() });
    if (!resp?.success) {
      settingsMsg.textContent = resp?.error || "Save failed";
      settingsMsg.classList.add("error");
      return;
    }
    settingsMsg.textContent = "Saved";
    refreshMcpStatus();
  });

  document.getElementById("settings-test").addEventListener("click", async () => {
    const form = readSettingsFromForm();
    if (!form.mcpEnabled) {
      settingsMsg.textContent = "Enable MCP first, then Test";
      settingsMsg.classList.add("error");
      return;
    }
    settingsMsg.textContent = "Testing…";
    settingsMsg.classList.remove("error");
    const saveResp = await send({ action: "saveSettings", settings: form });
    if (!saveResp?.success) {
      settingsMsg.textContent = saveResp?.error || "Save failed before test";
      settingsMsg.classList.add("error");
      return;
    }
    const resp = await send({ action: "checkMcpServer" });
    if (resp?.disabled) {
      settingsMsg.textContent = "MCP not enabled";
      settingsMsg.classList.add("error");
    } else if (resp?.connected) {
      settingsMsg.textContent = `Connected (${resp.url || "ok"})`;
      settingsMsg.classList.remove("error");
    } else {
      settingsMsg.textContent =
        resp?.error || `Unreachable${resp?.status ? ` (${resp.status})` : ""}`;
      settingsMsg.classList.add("error");
    }
    refreshMcpStatus();
  });

  async function refreshMcpStatus() {
    const settings = await send({ action: "getSettings" });
    serverStatus.classList.remove("connected", "disconnected", "idle");
    if (!settings?.mcpEnabled || !String(settings.mcpUrl || "").trim()) {
      serverStatus.classList.add("idle");
      serverStatus.title = "MCP not configured (optional)";
      serverWarning.classList.add("hidden");
      return;
    }
    const resp = await send({ action: "checkMcpServer" });
    if (resp?.disabled || resp?.configured === false) {
      serverStatus.classList.add("idle");
      serverStatus.title = "MCP not configured (optional)";
      serverWarning.classList.add("hidden");
      return;
    }
    if (resp?.connected) {
      serverStatus.classList.add("connected");
      serverStatus.title = "MCP connected";
      serverWarning.classList.add("hidden");
    } else {
      serverStatus.classList.add("disconnected");
      serverStatus.title = "MCP unreachable";
      serverWarning.classList.remove("hidden");
    }
  }

  function applyLiveStats(s) {
    if (!s) return;
    applyStats({
      logs: s.logs,
      errors: s.errors,
      network: s.networkCount,
      console: s.console,
      har: s.harCount,
    });
    updateHarCount(s.harCount || 0);
    if (s.active) {
      if (!isActive) setActiveState(true, s.mode || currentMode, !!s.paused);
      else if (s.paused !== isPaused || (s.mode && s.mode !== currentMode)) {
        setPausedUi(!!s.paused, s.mode || currentMode);
      }
      if (recordTip && (s.harCount > 0 || s.networkCount > 0)) {
        recordTip.classList.add("hidden");
      }
    } else if (isActive === false && (s.hasLastSession || s.harCount > 0 || s.logs > 0)) {
      hasLastSession = true;
      statsEl.classList.remove("hidden");
      updateLastSessionBanner();
    }
  }

  async function loadSettingsIntoForm() {
    const s = await send({ action: "getSettings" });
    if (!s || s.error) return;
    document.getElementById("mcp-enabled").checked = !!s.mcpEnabled;
    document.getElementById("mcp-url").value = s.mcpUrl || "";
    document.getElementById("auth-type").value = s.authType || "none";
    document.getElementById("auth-token").value = s.authToken || "";
    document.getElementById("auth-username").value = s.authUsername || "";
    document.getElementById("auth-password").value = s.authPassword || "";
    document.getElementById("auth-header-name").value = s.authHeaderName || "Authorization";
    document.getElementById("auth-header-value").value = s.authHeaderValue || "";
    document.getElementById("filter-noise").checked = s.filterNoiseTraffic !== false;
    document.getElementById("hermes-enabled").checked = !!s.hermesEnabled;
    document.getElementById("hermes-url").value =
      s.hermesUrl || "http://127.0.0.1:16319/devtools-capture";
    document.getElementById("hermes-header-name").value = s.hermesHeaderName || "";
    document.getElementById("hermes-header-value").value = s.hermesHeaderValue || "";
    document.getElementById("openclaw-enabled").checked = !!s.openclawEnabled;
    document.getElementById("openclaw-url").value =
      s.openclawUrl || "http://127.0.0.1:18792/devtools-capture";
    document.getElementById("openclaw-header-name").value = s.openclawHeaderName || "";
    document.getElementById("openclaw-header-value").value = s.openclawHeaderValue || "";
    syncAuthFields();
    syncMcpFields();
    syncBridgeFields();
  }

  function readSettingsFromForm() {
    return {
      mcpEnabled: document.getElementById("mcp-enabled").checked,
      mcpUrl: document.getElementById("mcp-url").value.trim(),
      authType: document.getElementById("auth-type").value,
      authToken: document.getElementById("auth-token").value,
      authUsername: document.getElementById("auth-username").value,
      authPassword: document.getElementById("auth-password").value,
      authHeaderName: document.getElementById("auth-header-name").value.trim() || "Authorization",
      authHeaderValue: document.getElementById("auth-header-value").value,
      filterNoiseTraffic: document.getElementById("filter-noise").checked,
      hermesEnabled: document.getElementById("hermes-enabled").checked,
      hermesUrl: document.getElementById("hermes-url").value.trim(),
      hermesHeaderName: document.getElementById("hermes-header-name").value.trim(),
      hermesHeaderValue: document.getElementById("hermes-header-value").value,
      openclawEnabled: document.getElementById("openclaw-enabled").checked,
      openclawUrl: document.getElementById("openclaw-url").value.trim(),
      openclawHeaderName: document.getElementById("openclaw-header-name").value.trim(),
      openclawHeaderValue: document.getElementById("openclaw-header-value").value,
    };
  }

  function syncAuthFields() {
    const type = document.getElementById("auth-type").value;
    document.getElementById("auth-bearer").classList.toggle("hidden", type !== "bearer");
    document.getElementById("auth-basic").classList.toggle("hidden", type !== "basic");
    document.getElementById("auth-header").classList.toggle("hidden", type !== "header");
  }

  function syncMcpFields() {
    const on = document.getElementById("mcp-enabled").checked;
    document.getElementById("mcp-fields").classList.toggle("hidden", !on);
    document.getElementById("settings-test").disabled = !on;
  }

  function syncBridgeFields() {
    document
      .getElementById("hermes-fields")
      .classList.toggle("hidden", !document.getElementById("hermes-enabled").checked);
    document
      .getElementById("openclaw-fields")
      .classList.toggle("hidden", !document.getElementById("openclaw-enabled").checked);
  }

  function updateHarCount(count) {
    harCount.textContent = `${count} request${count === 1 ? "" : "s"}`;
  }

  function applyStats(stats) {
    if (!stats) return;
    document.getElementById("stat-logs").textContent = stats.logs ?? 0;
    const actionsEl = document.getElementById("stat-actions");
    if (actionsEl) actionsEl.textContent = stats.actions ?? 0;
    document.getElementById("stat-errors").textContent = stats.errors ?? 0;
    document.getElementById("stat-network").textContent = stats.network ?? 0;
    document.getElementById("stat-console").textContent = stats.console ?? 0;
    if (stats.har != null) updateHarCount(stats.har);
  }

  function applyStatus(resp) {
    if (!resp || resp.error) {
      setActiveState(false);
      return;
    }
    hasLastSession = !!resp.hasLastSession;
    if (resp.active) {
      setActiveState(true, resp.mode, resp.paused, {
        awaitingTab: !!resp.awaitingTab,
        following: !!resp.following,
        tip: resp.tip,
      });
      if (resp.stats) applyStats(resp.stats);
      updateHarCount(resp.harCount || 0);
    } else {
      setActiveState(false);
      if (resp.stats) {
        statsEl.classList.remove("hidden");
        applyStats(resp.stats);
      }
      updateHarCount(resp.harCount || 0);
      updateLastSessionBanner();
    }
  }

  function updateLastSessionBanner() {
    if (!lastSessionBanner) return;
    if (!isActive && hasLastSession) {
      lastSessionBanner.classList.remove("hidden");
    } else {
      lastSessionBanner.classList.add("hidden");
    }
  }

  function setPausedUi(paused, mode, extras = {}) {
    isPaused = !!paused;
    currentMode = mode || currentMode;
    sessionLabel.classList.remove("hidden");
    if (extras.awaitingTab) {
      sessionLabel.textContent = `Waiting for next page · ${modeLabel(currentMode)}`;
    } else {
      sessionLabel.textContent = isPaused
        ? `Paused · ${modeLabel(currentMode)}`
        : `Recording · ${modeLabel(currentMode)}`;
    }
    pauseText.textContent = isPaused ? "Resume" : "Pause";
    pauseBtn.classList.toggle("is-paused", isPaused);
    pauseBtn.title = isPaused ? "Recording is paused — click to resume" : "Pause recording";
    if (recordTip && extras.tip) {
      recordTip.textContent = extras.tip;
      recordTip.classList.remove("hidden");
    }
  }

  function setActiveState(active, mode = null, paused = false, extras = {}) {
    isActive = active;
    currentMode = mode;
    isPaused = !!paused;

    idleControls.classList.toggle("hidden", active);
    activeControls.classList.toggle("hidden", !active);

    if (active) {
      statsEl.classList.remove("hidden");
      setPausedUi(paused, mode, extras);
      hasLastSession = false;
      updateLastSessionBanner();
      if (recordTip) {
        if (extras.tip) recordTip.textContent = extras.tip;
        else if (!extras.awaitingTab) {
          recordTip.textContent =
            "Recording continues across page closes until you click Stop. Interact with the page to capture traffic.";
        }
        recordTip.classList.remove("hidden");
      }
      startStatsPolling();
    } else {
      pauseBtn.classList.remove("is-paused");
      pauseText.textContent = "Pause";
      sessionLabel.classList.add("hidden");
      if (recordTip) recordTip.classList.add("hidden");
      stopStatsPolling();
      updateLastSessionBanner();
      if (!hasLastSession) {
        statsEl.classList.add("hidden");
        document.getElementById("stat-logs").textContent = "0";
        const actionsEl = document.getElementById("stat-actions");
        if (actionsEl) actionsEl.textContent = "0";
        document.getElementById("stat-errors").textContent = "0";
        document.getElementById("stat-network").textContent = "0";
        document.getElementById("stat-console").textContent = "0";
      } else {
        statsEl.classList.remove("hidden");
      }
    }
  }

  function startStatsPolling() {
    updateStats();
    if (statsInterval) clearInterval(statsInterval);
    statsInterval = setInterval(updateStats, 1500);
  }

  function startIdleLastSessionPolling() {
    // one refresh after stop is enough
  }

  function stopStatsPolling() {
    if (statsInterval) {
      clearInterval(statsInterval);
      statsInterval = null;
    }
  }

  async function updateStats() {
    const resp = await send({
      action: "getJournal",
      tabId: currentTabId,
      statsOnly: true,
    });
    if (!resp || resp.error) return;
    if (resp.stats) applyStats(resp.stats);
    updateHarCount(resp.harCount || 0);
    if (resp.active) {
      if (resp.paused !== isPaused || (resp.mode && resp.mode !== currentMode)) {
        setPausedUi(!!resp.paused, resp.mode || currentMode);
      }
      // Hide tip once we have traffic
      if (recordTip && (resp.harCount > 0 || (resp.stats?.network || 0) > 0)) {
        recordTip.classList.add("hidden");
      }
    }
  }
});
