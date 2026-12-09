# AMI DevTools MCP Logger 1.7.0

Status: prepared locally; not submitted to Chrome Web Store.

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

## Release gates

1. Make this companion source available from the GitHub repository before publishing onboarding instructions that reference it.
2. Load the packaged extension in Chrome and verify capture, export, settings persistence, sharing and stop against the companion.
3. Upload the extension ZIP, AMI icon, two 1280x800 screenshots, and updated description in the developer dashboard.
4. Submit for Google review. Submission is not immediate public availability.

Google requested account password verification during this task. Figma was not connected; interface and store artwork were built directly in HTML/CSS using supplied AMI logos.

References checked: https://developers.openai.com/learn/docs-mcp ; https://cursor.com/guides/coding-agent-mcp ; https://opencode.ai/docs/mcp-servers/ ; https://developer.chrome.com/docs/webstore/images
