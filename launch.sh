#!/bin/bash
# Launch Chromium with the DevTools MCP Logger extension loaded
# This script also starts the MCP server if not already running

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXTENSION_DIR="$SCRIPT_DIR/chrome-extension"
MCP_SERVER_DIR="$SCRIPT_DIR/mcp-server"

echo "=== DevTools MCP Logger ==="

# Check if MCP server is already running on port 9223
if curl -s http://127.0.0.1:9223/health > /dev/null 2>&1; then
    echo "[✓] MCP server already running on port 9223"
else
    echo "[*] Starting MCP server..."
    cd "$MCP_SERVER_DIR"
    node server.js &
    MCP_PID=$!
    sleep 2
    if curl -s http://127.0.0.1:9223/health > /dev/null 2>&1; then
        echo "[✓] MCP server started (PID: $MCP_PID)"
    else
        echo "[✗] Failed to start MCP server"
        kill $MCP_PID 2>/dev/null
        exit 1
    fi
fi

# Launch Chrome with extension
echo "[*] Launching Chrome with DevTools MCP Logger extension..."
if command -v google-chrome &> /dev/null; then
    google-chrome --load-extension="$EXTENSION_DIR" &
elif command -v chromium-browser &> /dev/null; then
    chromium-browser --load-extension="$EXTENSION_DIR" &
elif command -v chromium &> /dev/null; then
    chromium --load-extension="$EXTENSION_DIR" &
else
    echo "[✗] No Chrome/Chromium browser found"
    echo "    Please open chrome://extensions manually and load the extension from:"
    echo "    $EXTENSION_DIR"
    exit 1
fi

echo ""
echo "[✓] Done! The extension should appear in your browser toolbar."
echo "    Click it to activate recording on any page."
echo ""
echo "    MCP server is registered in VS Code at: ~/.config/Code/User/mcp.json"
echo "    GitHub Copilot can now access chrome-devtools MCP tools & resources."
