/**
 * DevTools MCP Logger - Log Journal (Firefox)
 */
const chrome = typeof browser !== "undefined" ? browser : globalThis.chrome;

let allEntries = [];
let filteredEntries = [];
let currentFilter = "all";
let currentSearch = "";
let pollInterval = null;
let autoScroll = true;

const params = new URLSearchParams(window.location.search);
const tabId = parseInt(params.get("tabId"), 10);

document.addEventListener("DOMContentLoaded", () => {
  const entriesContainer = document.getElementById("journal-entries");
  const filterSelect = document.getElementById("filter-category");
  const searchInput = document.getElementById("search-input");
  const copyBtn = document.getElementById("copy-btn");
  const copyJsonBtn = document.getElementById("copy-json-btn");
  const exportHarBtn = document.getElementById("export-har-btn");
  const exportMdBtn = document.getElementById("export-md-btn");
  const exportTxtBtn = document.getElementById("export-txt-btn");
  const exportActionsBtn = document.getElementById("export-actions-btn");
  const clearBtn = document.getElementById("clear-btn");
  const statusText = document.getElementById("status-text");
  const entryCount = document.getElementById("entry-count");
  const toast = document.getElementById("copy-toast");

  function downloadExport(format) {
    chrome.runtime.sendMessage({ action: "export", tabId, format }, async (resp) => {
      if (chrome.runtime.lastError) {
        showToast(chrome.runtime.lastError.message);
        return;
      }
      try {
        if (!resp?.success) {
          showToast(resp?.error || "Export failed");
          return;
        }
        if (!resp.exportId) {
          showToast("Export missing file id");
          return;
        }
        showToast("Saving…");
        const saved = await downloadExportFromIdb(resp.exportId);
        showToast(`Exported ${saved.filename || format}`);
      } catch (err) {
        showToast(err?.message || "Export failed");
      }
    });
  }

  // Filter change
  filterSelect.addEventListener("change", (e) => {
    currentFilter = e.target.value;
    applyFilters();
  });

  // Search
  searchInput.addEventListener("input", (e) => {
    currentSearch = e.target.value.toLowerCase();
    applyFilters();
  });

  // Copy all as text
  copyBtn.addEventListener("click", () => {
    const text = filteredEntries
      .map((e) => {
        const time = formatTime(e.timestamp);
        const summary = summarizeEntry(e);
        return `[${time}] [${e.category}] ${e.type}: ${summary}`;
      })
      .join("\n");
    copyToClipboard(text);
  });

  // Copy as JSON
  copyJsonBtn.addEventListener("click", () => {
    copyToClipboard(JSON.stringify(filteredEntries, null, 2));
  });

  exportHarBtn.addEventListener("click", () => downloadExport("har"));
  exportMdBtn.addEventListener("click", () => downloadExport("md"));
  exportTxtBtn.addEventListener("click", () => downloadExport("txt"));
  if (exportActionsBtn) {
    exportActionsBtn.addEventListener("click", () => downloadExport("actions"));
  }

  // Clear
  clearBtn.addEventListener("click", () => {
    allEntries = [];
    filteredEntries = [];
    renderEntries();
  });

  // Auto-scroll detection
  entriesContainer.addEventListener("scroll", () => {
    const { scrollTop, scrollHeight, clientHeight } = entriesContainer;
    autoScroll = scrollHeight - scrollTop - clientHeight < 50;
  });

  function applyFilters() {
    filteredEntries = allEntries.filter((entry) => {
      if (currentFilter !== "all" && entry.category !== currentFilter) return false;
      if (currentSearch) {
        const text = JSON.stringify(entry).toLowerCase();
        return text.includes(currentSearch);
      }
      return true;
    });
    renderEntries();
  }

  function renderEntries() {
    entryCount.textContent = `${filteredEntries.length} entries`;
    if (filteredEntries.length === 0) {
      entriesContainer.innerHTML = `
        <div class="empty-state">
          <p>No log entries${currentFilter !== "all" ? " for this category" : ""}.</p>
          <p>Activate the extension on a page to start recording.</p>
        </div>`;
      return;
    }

    // Render (limit to last 2000 for performance)
    const toRender = filteredEntries.slice(-2000);
    const fragment = document.createDocumentFragment();
    for (const entry of toRender) {
      fragment.appendChild(createEntryElement(entry));
    }
    entriesContainer.innerHTML = "";
    entriesContainer.appendChild(fragment);

    if (autoScroll) {
      entriesContainer.scrollTop = entriesContainer.scrollHeight;
    }
  }

  function createEntryElement(entry) {
    const div = document.createElement("div");
    div.className = `log-entry ${entry.category}`;

    const time = document.createElement("span");
    time.className = "log-time";
    time.textContent = formatTime(entry.timestamp);

    const cat = document.createElement("span");
    cat.className = `log-category ${entry.category}`;
    cat.textContent = entry.category;

    const type = document.createElement("span");
    type.className = "log-type";
    type.textContent = entry.type;

    const data = document.createElement("span");
    data.className = "log-data";
    data.textContent = summarizeEntry(entry);

    const copyBtnEl = document.createElement("button");
    copyBtnEl.className = "log-entry-copy";
    copyBtnEl.textContent = "📋";
    copyBtnEl.title = "Copy this entry";
    copyBtnEl.addEventListener("click", (e) => {
      e.stopPropagation();
      copyToClipboard(JSON.stringify(entry, null, 2));
    });

    div.appendChild(time);
    div.appendChild(cat);
    div.appendChild(type);
    div.appendChild(data);
    div.appendChild(copyBtnEl);

    if (entry.category === "network" && (entry.data?.headers || entry.data?.cookies)) {
      div.style.cursor = "pointer";
      div.title = "Click to show headers & cookies";
      div.addEventListener("click", () => {
        const existing = div.querySelector(".log-detail");
        if (existing) {
          existing.remove();
          return;
        }
        const detail = document.createElement("pre");
        detail.className = "log-detail";
        const d = entry.data || {};
        const lines = [];
        if (d.method || d.url) lines.push(`${d.method || ""} ${d.url || ""}`.trim());
        if (d.status != null) lines.push(`Status: ${d.status} ${d.statusText || ""}`);
        if (d.cookies?.length) {
          lines.push("Cookies:");
          for (const c of d.cookies) {
            lines.push(`  ${c.name}=${c.value}${c.domain ? `  domain=${c.domain}` : ""}`);
          }
        }
        if (d.headers?.length) {
          lines.push("Headers:");
          for (const h of d.headers) lines.push(`  ${h.name}: ${h.value}`);
        } else if (d.headers && typeof d.headers === "object") {
          lines.push("Headers:");
          for (const [k, v] of Object.entries(d.headers)) lines.push(`  ${k}: ${v}`);
        }
        if (d.postData) {
          lines.push("Body:");
          lines.push(String(d.postData).slice(0, 4000));
        }
        detail.textContent = lines.join("\n") || JSON.stringify(d, null, 2);
        div.appendChild(detail);
      });
    }

    return div;
  }

  function summarizeEntry(entry) {
    const d = entry.data;
    if (!d) return "";

    switch (entry.category) {
      case "action": {
        const meta = d.meta || d.meta_el || {};
        if (entry.type === "click") {
          return `click (${d.x ?? "?"},${d.y ?? "?"}) ${meta.selector || meta.text || d.url || ""}`;
        }
        if (entry.type === "input") return `input ${d.value ?? ""} ${meta.selector || ""}`;
        if (entry.type === "navigation") return `${d.kind || "nav"} ${d.url || ""}`;
        if (entry.type === "keydown") return `key ${d.key || d.code || ""}`;
        if (entry.type === "scroll") return `scroll ${d.scrollX},${d.scrollY}`;
        if (entry.type === "form_submit") return `submit ${d.method || ""} ${d.action || meta.selector || ""}`;
        return JSON.stringify(d).slice(0, 200);
      }
      case "error":
        return d.text || d.description || d.errorText || JSON.stringify(d);
      case "network": {
        const cookieN = Array.isArray(d.cookies) ? d.cookies.length : 0;
        const headerN = Array.isArray(d.headers)
          ? d.headers.length
          : d.headers && typeof d.headers === "object"
            ? Object.keys(d.headers).length
            : 0;
        const meta = [];
        if (headerN) meta.push(`${headerN} hdr`);
        if (cookieN) meta.push(`${cookieN} cookie`);
        const suffix = meta.length ? ` [${meta.join(", ")}]` : "";
        if (entry.type === "request") return `${d.method || "GET"} ${d.url || ""}${suffix}`;
        if (entry.type === "response") return `${d.status} ${d.url || ""}${suffix}`;
        if (entry.type === "loading_failed") return `FAILED: ${d.errorText} ${d.requestId || ""}`;
        return JSON.stringify(d);
      }
      case "console":
        return d.text || (d.args || []).join(" ") || JSON.stringify(d);
      case "dom":
        if (entry.type === "frame_navigated") return d.url || "";
        return JSON.stringify(d);
      case "performance":
        if (entry.type === "metrics") {
          const m = d.metrics;
          if (Array.isArray(m)) {
            return m.map((metric) => `${metric.name}=${metric.value}`).join(", ");
          }
        }
        return JSON.stringify(d);
      case "source":
        return d.url || "";
      default:
        return JSON.stringify(d);
    }
  }

  function formatTime(ts) {
    if (!ts) return "--:--:--";
    const date = new Date(ts);
    return date.toLocaleTimeString("en-US", { hour12: false }) + "." + 
           String(date.getMilliseconds()).padStart(3, "0");
  }

  function copyToClipboard(text) {
    navigator.clipboard.writeText(text).then(() => {
      showToast("Copied to clipboard!");
    });
  }

  function showToast(message) {
    toast.textContent = message;
    toast.classList.remove("hidden");
    setTimeout(() => toast.classList.add("hidden"), 2000);
  }

  // Poll for updates
  function pollJournal() {
    if (!tabId || isNaN(tabId)) {
      statusText.textContent = "No tab ID specified";
      return;
    }

    chrome.runtime.sendMessage({ action: "getJournal", tabId }, (resp) => {
      if (chrome.runtime.lastError) {
        statusText.textContent = "Extension disconnected";
        return;
      }

      if (!resp) {
        statusText.textContent = "No response from extension";
        return;
      }

      statusText.textContent = resp.active
        ? resp.paused
          ? "❚❚ Paused"
          : `● Recording${resp.mode ? ` (${resp.mode})` : ""}`
        : "○ Inactive";
      statusText.style.color = resp.active
        ? resp.paused
          ? "#f9e2af"
          : "#a6e3a1"
        : "#6c7086";

      if (resp.journal && resp.journal.length !== allEntries.length) {
        allEntries = resp.journal;
        applyFilters();
      }
    });
  }

  pollJournal();
  pollInterval = setInterval(pollJournal, 1000);
});
