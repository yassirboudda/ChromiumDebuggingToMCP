# DevTools MCP Logger

A Chrome extension + MCP server that captures browser activity (network requests, console output, errors, DOM mutations, performance metrics), **exports network traffic as HAR**, and optionally exposes it to AI assistants via the Model Context Protocol (MCP).

## How It Works

```
┌─────────────────┐     HTTP (localhost:9223)    ┌──────────────────┐     stdio     ┌───────────────┐
│  Chrome Browser  │ ──────────────────────────▶  │  MCP Server      │ ◀──────────▶  │  VS Code /    │
│  Extension       │   POST /events               │  (Node.js)       │   MCP proto   │  GitHub Copilot│
│  (debugger API)  │   POST /meta                 │  In-memory store │               │               │
│                  │   DELETE on page close        │                  │               │               │
└─────────────────┘                               └──────────────────┘               └───────────────┘
```

1. **Chrome Extension** uses `chrome.debugger` API to attach to any tab and capture all CDP (Chrome DevTools Protocol) events
2. **Events are sent** via HTTP to a local MCP server running on port 9223
3. **MCP Server** stores everything in memory and exposes it as MCP tools/resources
4. **GitHub Copilot** (or any MCP client) can query the captured data to understand page behavior and debug issues
5. **Auto-cleanup**: When you close the monitored page, all session data is automatically cleared

## Features

### Chrome Extension
- One-click activation per tab (click the extension icon → "Activate")
- Real-time capture of:
  - **Network requests** (URLs, methods, status codes, headers, timing, response bodies when available)
  - **Console output** (log, warn, error, info with stack traces)
  - **JavaScript errors** & exceptions
  - **DOM mutations** (node insertions, removals, attribute changes)
  - **Performance metrics** (page load, DOMContentLoaded, etc.)
  - **Script sources** parsed by the browser
- **HAR 1.2 export** — click **Export HAR** in the popup or Journal to download a `.har` file
- **Recording indicator** (red "REC" badge) on active tabs
- **Log Journal** window with:
  - Category filtering (errors, network, console, DOM, performance, sources)
  - Full search across all logs
  - Copy all as text or JSON
  - HAR export
  - Per-entry copy button
  - Auto-scroll with manual override
- Works offline for HAR export — the local MCP server is optional
- Auto-cleanup on page close or deactivation

### MCP Server
- Exposes tools for GitHub Copilot:
  - `get_active_sessions` - List all monitored tabs
  - `get_all_logs` - Get all captured data
  - `get_session_logs` - Get logs for specific tab with category filter
  - `get_errors` - Get only errors/exceptions
  - `get_network_requests` - Get network activity
  - `get_console_output` - Get console messages
  - `clear_session` / `clear_all_sessions` - Manual cleanup
- Exposes resources:
  - `chrome-devtools://overview` - Session overview
  - `chrome-devtools://logs` - All logs
  - `chrome-devtools://errors` - All errors

## Installation

### 1. Install MCP Server

```bash
cd mcp-server
npm install
```

### 2. Register MCP Server in VS Code

The MCP server is already configured in `~/.config/Code/User/mcp.json`. If you need to add it manually:

```json
{
  "servers": {
    "chrome-devtools": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/ChromiumDebuggingToMCP/mcp-server/server.js"]
    }
  }
}
```

### 3. Load Chrome Extension

1. Open Chrome and navigate to `chrome://extensions`
2. Enable "Developer mode" (toggle in top right)
3. Click "Load unpacked"
4. Select the `chrome-extension/` folder from this project

### 4. Quick Launch (Alternative)

```bash
./launch.sh
```

This starts the MCP server and launches Chrome with the extension pre-loaded.

## Usage

1. **Start the MCP server**: It starts automatically when GitHub Copilot connects to it via VS Code
2. **Navigate to any page** in Chrome
3. **Click the extension icon** in the toolbar
4. **Click "Activate"** to start recording
5. **Interact with the page** - all activity is captured
6. **In VS Code**, open GitHub Copilot Chat and add context from the `chrome-devtools` MCP
7. **Ask Copilot** about errors, network issues, or page behavior - it has full context!
8. **Click "Deactivate"** or close the tab to stop and clean up

## Use with GitHub Copilot

In VS Code chat, you can now ask things like:
- "What errors are happening on my page?" (Copilot uses `get_errors` tool)
- "Show me the network requests that failed" (Copilot uses `get_network_requests`)
- "What's the console output?" (Copilot uses `get_console_output`)

## License

MIT
