# AMI DevTools MCP Logger 1.7.0

Status: submitted to Chrome Web Store on 9 December 2026; Google confirms Pending review. Automatic publication after approval is enabled. Companion and UI source published in GitHub commit 7ebf9fc.

Preserves the published 1.6.1 explicit per-tab capture fix. Adds AMI branding, light popup and journal styling, agent onboarding, and a shared local Streamable HTTP MCP server. Existing capture receiver and webhook settings remain under Advanced.

## Companion setup

Run Node.js 20.19+ and, from `mcp-server`, run:

```sh
npm ci
node server.js --http
```

Keep this process running on the same computer as Chrome. It listens only on 127.0.0.1:9333. Set AMI_PORT only when manually configuring a different port in the extension and clients. The popup's simple setup uses 9333.

Add the URL `http://127.0.0.1:9333/mcp` to your MCP client. Codex, Claude Code and current OpenCode CLI examples appear in the popup. Cursor's generated JSON belongs in `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global).

Agents receive tools for reading captured data, not unrestricted navigation/click control. Tools include get_active_sessions, get_all_logs, get_session_logs, get_errors, get_network_requests and get_console_output. Live sharing is off until explicitly enabled. Your agent queries the bridge; this does not inject messages into every running chat. Hermes/T3 require custom MCP support in their installed version; otherwise use Markdown export.

In the extension, open Connect your AI agent, click Enable local live sharing, then explicitly start a capture for the selected tab. Click Disable live sharing to stop forwarding. Stop ends recording. Captures can include sensitive browser content; only share recordings intended for your configured agent. Existing independent custom webhook receivers must be disabled separately.

Legacy stdio transport remains available with `node server.js` on receiver port 9223. HTTP mode allows multiple MCP clients to share captures from one process. Web origins and unexpected Host headers are rejected. Only the published extension ID is accepted as a browser Origin. Data is held in memory; restart clears it. This version does not implement a remote/public authenticated service.

## Verification

Run `npm test` from mcp-server. Tests use synthetic data and exercise initialization, tool discovery, two clients reading shared captures, numeric tab ID conversion, session deletion, malformed payloads and origin rejection. Popup design and recording controls were exercised in a browser preview with mocked Chrome APIs, not a loaded unpacked extension. A final loaded-extension smoke test remains required before publishing.

## Release record

1. Companion and UI source pushed to the existing GitHub main branch with explicit user approval.
2. Loaded-extension smoke test was unavailable: browser URL policy blocked chrome://extensions. Capture engine remains byte-identical to published 1.6.1 and permissions are unchanged. Standard MCP integration tests and mocked browser-preview checks passed.
3. Extension ZIP, AMI icon, two 1280x800 screenshots, 440x280 promo tile and updated description uploaded through Codex browser control. Four old screenshots, old icon and old promo tile removed with explicit user approval.
4. Google confirms Pending review. Submission is not immediate public availability.

User completed Google's account password verification during this task. Figma was not connected; interface and store artwork were built directly in HTML/CSS using supplied AMI logos.

References checked: https://developers.openai.com/learn/docs-mcp ; https://cursor.com/guides/coding-agent-mcp ; https://opencode.ai/docs/mcp-servers/ ; https://developer.chrome.com/docs/webstore/images
