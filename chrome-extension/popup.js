/**
 * DevTools MCP Logger - Popup
 */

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
  if (mode === "logs") return "Logs";
  if (mode === "network") return "Network";
  if (mode === "both") return "Logs + Network";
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

  refreshMcpStatus();
  loadSettingsIntoForm();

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
    const resp = await send({ action: "export", tabId: currentTabId, format });
    exportBtn.disabled = false;
    if (!resp?.success) {
      alert(resp?.error || "Export failed");
      return;
    }
    if (resp.via === "message" && resp.content) {
      downloadBlob(resp.filename, resp.mime, resp.content);
    }
    // downloads API shows the save dialog; nothing else needed
  });

  settingsBtn.addEventListener("click", () => {
    settingsPanel.classList.toggle("hidden");
  });

  document.getElementById("auth-type").addEventListener("change", syncAuthFields);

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
    settingsMsg.textContent = "Testing…";
    settingsMsg.classList.remove("error");
    const saveResp = await send({
      action: "saveSettings",
      settings: readSettingsFromForm(),
    });
    if (!saveResp?.success) {
      settingsMsg.textContent = saveResp?.error || "Save failed before test";
      settingsMsg.classList.add("error");
      return;
    }
    const resp = await send({ action: "checkMcpServer" });
    if (resp?.connected) {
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
    const resp = await send({ action: "checkMcpServer" });
    if (resp?.connected) {
      serverStatus.classList.remove("disconnected");
      serverStatus.classList.add("connected");
      serverWarning.classList.add("hidden");
    } else {
      serverStatus.classList.remove("connected");
      serverStatus.classList.add("disconnected");
      serverWarning.classList.remove("hidden");
    }
  }

  async function loadSettingsIntoForm() {
    const s = await send({ action: "getSettings" });
    if (!s || s.error) return;
    document.getElementById("mcp-url").value = s.mcpUrl || "";
    document.getElementById("auth-type").value = s.authType || "none";
    document.getElementById("auth-token").value = s.authToken || "";
    document.getElementById("auth-username").value = s.authUsername || "";
    document.getElementById("auth-password").value = s.authPassword || "";
    document.getElementById("auth-header-name").value = s.authHeaderName || "Authorization";
    document.getElementById("auth-header-value").value = s.authHeaderValue || "";
    syncAuthFields();
  }

  function readSettingsFromForm() {
    return {
      mcpUrl: document.getElementById("mcp-url").value.trim() || "http://127.0.0.1:9223",
      authType: document.getElementById("auth-type").value,
      authToken: document.getElementById("auth-token").value,
      authUsername: document.getElementById("auth-username").value,
      authPassword: document.getElementById("auth-password").value,
      authHeaderName: document.getElementById("auth-header-name").value.trim() || "Authorization",
      authHeaderValue: document.getElementById("auth-header-value").value,
    };
  }

  function syncAuthFields() {
    const type = document.getElementById("auth-type").value;
    document.getElementById("auth-bearer").classList.toggle("hidden", type !== "bearer");
    document.getElementById("auth-basic").classList.toggle("hidden", type !== "basic");
    document.getElementById("auth-header").classList.toggle("hidden", type !== "header");
  }

  function updateHarCount(count) {
    harCount.textContent = `${count} request${count === 1 ? "" : "s"}`;
  }

  function applyStats(stats) {
    if (!stats) return;
    document.getElementById("stat-logs").textContent = stats.logs ?? 0;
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
      setActiveState(true, resp.mode, resp.paused);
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

  function setPausedUi(paused, mode) {
    isPaused = !!paused;
    currentMode = mode || currentMode;
    sessionLabel.classList.remove("hidden");
    sessionLabel.textContent = isPaused
      ? `Paused · ${modeLabel(currentMode)}`
      : `Recording · ${modeLabel(currentMode)}`;
    pauseText.textContent = isPaused ? "Resume" : "Pause";
    pauseBtn.classList.toggle("is-paused", isPaused);
    pauseBtn.title = isPaused ? "Recording is paused — click to resume" : "Pause recording";
  }

  function setActiveState(active, mode = null, paused = false) {
    isActive = active;
    currentMode = mode;
    isPaused = !!paused;

    idleControls.classList.toggle("hidden", active);
    activeControls.classList.toggle("hidden", !active);

    if (active) {
      statsEl.classList.remove("hidden");
      setPausedUi(paused, mode);
      hasLastSession = false;
      updateLastSessionBanner();
      startStatsPolling();
    } else {
      pauseBtn.classList.remove("is-paused");
      pauseText.textContent = "Pause";
      sessionLabel.classList.add("hidden");
      stopStatsPolling();
      updateLastSessionBanner();
      if (!hasLastSession) {
        statsEl.classList.add("hidden");
        document.getElementById("stat-logs").textContent = "0";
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
    else {
      document.getElementById("stat-logs").textContent = resp.stats?.logs ?? 0;
    }
    updateHarCount(resp.harCount || 0);
    if (resp.active) {
      if (resp.paused !== isPaused || resp.mode !== currentMode) {
        setPausedUi(!!resp.paused, resp.mode || currentMode);
      }
    }
  }
});
