/**
 * DevTools MCP Logger - Popup
 */

let currentTabId = null;
let isActive = false;
let isPaused = false;
let currentMode = null;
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

  chrome.runtime.sendMessage({ action: "getStatus", tabId: currentTabId }, (resp) => {
    if (resp?.active) {
      setActiveState(true, resp.mode, resp.paused);
    } else {
      setActiveState(false);
    }
    updateHarCount(resp?.harCount || 0);
    modeButtons.forEach((b) => {
      b.disabled = false;
    });
  });

  modeButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.mode;
      btn.disabled = true;
      chrome.runtime.sendMessage(
        { action: "activate", tabId: currentTabId, mode },
        (resp) => {
          if (resp?.success) {
            setActiveState(true, mode, false);
          } else {
            alert("Failed to activate: " + (resp?.error || "Unknown error"));
          }
          modeButtons.forEach((b) => {
            b.disabled = false;
          });
        }
      );
    });
  });

  pauseBtn.addEventListener("click", () => {
    const action = isPaused ? "resume" : "pause";
    chrome.runtime.sendMessage({ action, tabId: currentTabId }, (resp) => {
      if (resp?.success) {
        setActiveState(true, resp.mode || currentMode, !!resp.paused);
      }
    });
  });

  stopBtn.addEventListener("click", () => {
    stopBtn.disabled = true;
    chrome.runtime.sendMessage({ action: "stop", tabId: currentTabId }, () => {
      chrome.runtime.sendMessage({ action: "getStatus", tabId: currentTabId }, (resp) => {
        setActiveState(false);
        updateHarCount(resp?.harCount || 0);
        stopBtn.disabled = false;
      });
    });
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

  exportMenu.addEventListener("click", (e) => {
    e.stopPropagation();
    const btn = e.target.closest("button[data-format]");
    if (!btn) return;
    exportMenu.classList.add("hidden");
    const format = btn.dataset.format;
    chrome.runtime.sendMessage(
      { action: "export", tabId: currentTabId, format },
      (resp) => {
        if (!resp?.success) {
          alert(resp?.error || "Export failed");
          return;
        }
        if (format === "har" && resp.entryCount === 0) {
          alert("No network requests recorded yet. Use Network or Both mode, then browse.");
          return;
        }
        if ((format === "md" || format === "txt") && resp.entryCount === 0) {
          alert("Nothing to export yet. Start recording first.");
          return;
        }
        downloadBlob(resp.filename, resp.mime, resp.content);
      }
    );
  });

  settingsBtn.addEventListener("click", () => {
    settingsPanel.classList.toggle("hidden");
  });

  document.getElementById("auth-type").addEventListener("change", syncAuthFields);

  document.getElementById("settings-save").addEventListener("click", () => {
    const settings = readSettingsFromForm();
    settingsMsg.textContent = "Saving…";
    settingsMsg.classList.remove("error");
    chrome.runtime.sendMessage({ action: "saveSettings", settings }, (resp) => {
      if (!resp?.success) {
        settingsMsg.textContent = resp?.error || "Save failed";
        settingsMsg.classList.add("error");
        return;
      }
      settingsMsg.textContent = "Saved";
      refreshMcpStatus();
    });
  });

  document.getElementById("settings-test").addEventListener("click", () => {
    settingsMsg.textContent = "Testing…";
    settingsMsg.classList.remove("error");
    // Save first so test uses current form values
    chrome.runtime.sendMessage(
      { action: "saveSettings", settings: readSettingsFromForm() },
      (saveResp) => {
        if (!saveResp?.success) {
          settingsMsg.textContent = saveResp?.error || "Save failed before test";
          settingsMsg.classList.add("error");
          return;
        }
        chrome.runtime.sendMessage({ action: "checkMcpServer" }, (resp) => {
          if (resp?.connected) {
            settingsMsg.textContent = `Connected (${resp.url || "ok"})`;
            settingsMsg.classList.remove("error");
            refreshMcpStatus();
          } else {
            settingsMsg.textContent =
              resp?.error || `Unreachable${resp?.status ? ` (${resp.status})` : ""}`;
            settingsMsg.classList.add("error");
            refreshMcpStatus();
          }
        });
      }
    );
  });

  function refreshMcpStatus() {
    chrome.runtime.sendMessage({ action: "checkMcpServer" }, (resp) => {
      if (resp?.connected) {
        serverStatus.classList.remove("disconnected");
        serverStatus.classList.add("connected");
        serverWarning.classList.add("hidden");
      } else {
        serverStatus.classList.remove("connected");
        serverStatus.classList.add("disconnected");
        serverWarning.classList.remove("hidden");
      }
    });
  }

  function loadSettingsIntoForm() {
    chrome.runtime.sendMessage({ action: "getSettings" }, (s) => {
      if (!s) return;
      document.getElementById("mcp-url").value = s.mcpUrl || "";
      document.getElementById("auth-type").value = s.authType || "none";
      document.getElementById("auth-token").value = s.authToken || "";
      document.getElementById("auth-username").value = s.authUsername || "";
      document.getElementById("auth-password").value = s.authPassword || "";
      document.getElementById("auth-header-name").value = s.authHeaderName || "Authorization";
      document.getElementById("auth-header-value").value = s.authHeaderValue || "";
      syncAuthFields();
    });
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

  function setActiveState(active, mode = null, paused = false) {
    isActive = active;
    isPaused = !!paused;
    currentMode = mode;

    idleControls.classList.toggle("hidden", active);
    activeControls.classList.toggle("hidden", !active);
    statsEl.classList.toggle("hidden", !active);

    if (active) {
      sessionLabel.classList.remove("hidden");
      sessionLabel.textContent = paused
        ? `Paused · ${modeLabel(mode)}`
        : `Recording · ${modeLabel(mode)}`;
      pauseText.textContent = paused ? "Resume" : "Pause";
      startStatsPolling();
    } else {
      sessionLabel.classList.add("hidden");
      sessionLabel.textContent = "";
      stopStatsPolling();
      document.getElementById("stat-logs").textContent = "0";
      document.getElementById("stat-errors").textContent = "0";
      document.getElementById("stat-network").textContent = "0";
      document.getElementById("stat-console").textContent = "0";
    }
  }

  function startStatsPolling() {
    updateStats();
    if (statsInterval) clearInterval(statsInterval);
    statsInterval = setInterval(updateStats, 1500);
  }

  function stopStatsPolling() {
    if (statsInterval) {
      clearInterval(statsInterval);
      statsInterval = null;
    }
  }

  function updateStats() {
    chrome.runtime.sendMessage({ action: "getJournal", tabId: currentTabId }, (resp) => {
      if (!resp) return;
      const journal = resp.journal || [];
      const errors = journal.filter((e) => e.category === "error").length;
      const consoleMsgs = journal.filter((e) => e.category === "console").length;
      document.getElementById("stat-logs").textContent = journal.length;
      document.getElementById("stat-errors").textContent = errors;
      document.getElementById("stat-network").textContent =
        resp.networkCount ?? journal.filter((e) => e.category === "network").length;
      document.getElementById("stat-console").textContent = consoleMsgs;
          updateHarCount(resp.harCount || 0);
          if (resp.active) {
            if (resp.paused !== isPaused || resp.mode !== currentMode) {
              isPaused = !!resp.paused;
              currentMode = resp.mode || currentMode;
              sessionLabel.classList.remove("hidden");
              sessionLabel.textContent = isPaused
                ? `Paused · ${modeLabel(currentMode)}`
                : `Recording · ${modeLabel(currentMode)}`;
              pauseText.textContent = isPaused ? "Resume" : "Pause";
            }
          }
    });
  }
});
