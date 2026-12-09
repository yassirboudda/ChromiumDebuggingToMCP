document.addEventListener('DOMContentLoaded', () => {
  const byId = id => document.getElementById(id);
  const endpoint = 'http://127.0.0.1:9333/mcp';
  byId('agent-toggle').setAttribute('aria-expanded', 'false');
  function syncSharingUi(enabled) {
    byId('mcp-enabled').dispatchEvent(new Event('change'));
    byId('auth-type').dispatchEvent(new Event('change'));
    const indicator = byId('server-status');
    indicator.classList.remove('idle', 'connected', 'disconnected');
    indicator.classList.add(enabled ? 'connected' : 'idle');
    indicator.title = enabled ? 'Local AMI bridge connected' : 'Live sharing disabled';
    byId('server-warning').classList.add('hidden');
  }
  const configs = {
    codex: `codex mcp add ami-devtools --url ${endpoint}`,
    cursor: JSON.stringify({mcpServers:{'ami-devtools':{url:endpoint}}},null,2),
    claude: `claude mcp add --transport http ami-devtools ${endpoint}`,
    opencode: `opencode mcp add ami-devtools --url ${endpoint}`,
    other: `Transport: Streamable HTTP\nServer URL: ${endpoint}\nAdd as a custom MCP server if supported by your app.\nAsk your agent to call get_active_sessions, then get_console_output or get_network_requests.`
  };
  function update() { byId('agent-config').value = configs[byId('agent-client').value]; }
  update();
  byId('agent-client').addEventListener('change', update);
  byId('agent-toggle').addEventListener('click', () => {
    const panel = byId('agent-setup');
    panel.classList.toggle('hidden');
    byId('agent-toggle').setAttribute('aria-expanded', String(!panel.classList.contains('hidden')));
  });
  byId('agent-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(byId('agent-config').value); byId('agent-message').textContent = 'Copied. Add this configuration to your agent, then enable sharing below.'; }
    catch { byId('agent-config').select(); byId('agent-message').textContent = 'Select and copy the setup above.'; }
  });
  byId('agent-connect').addEventListener('click', async () => {
    const button = byId('agent-connect'); button.disabled = true;
    const status = byId('agent-message');
    try {
      const current = await send({action:'getSettings'});
      if (current?.error) throw new Error(current.error);
      const enabled = current.mcpEnabled && current.mcpUrl === 'http://127.0.0.1:9333';
      if (enabled) {
        const saved = await send({action:'saveSettings', settings:{mcpEnabled:false}});
        if (!saved?.success) throw new Error(saved?.error || 'Could not disable sharing');
        byId('mcp-enabled').checked = false;
        syncSharingUi(false);
        button.textContent = 'Enable local live sharing'; status.textContent = 'Live sharing disabled. Local recording still works.'; return;
      }
      const response = await fetch('http://127.0.0.1:9333/health', {signal:AbortSignal.timeout(3000)});
      const health = await response.json();
      if (!response.ok || health.service !== 'ami-devtools' || health.mcp !== '/mcp') throw new Error('Start the AMI companion server with --http first.');
      const saved = await send({action:'saveSettings', settings:{mcpEnabled:true,mcpUrl:'http://127.0.0.1:9333',authType:'none'}});
      if (!saved?.success) throw new Error(saved?.error || 'Could not save sharing settings');
      byId('mcp-enabled').checked = true; byId('mcp-url').value = 'http://127.0.0.1:9333'; byId('auth-type').value = 'none';
      syncSharingUi(true);
      byId('mcp-fields').classList.remove('hidden'); byId('settings-test').disabled = false;
      button.textContent = 'Disable live sharing';
      status.textContent = 'Bridge ready. Start recording this tab. Your agent can now query live captures through MCP.';
    } catch (error) { status.textContent = 'Not connected. ' + error.message; }
    finally { button.disabled = false; }
  });
  send({action:'getSettings'}).then(settings => {
    if(settings.mcpEnabled && settings.mcpUrl === 'http://127.0.0.1:9333') {
      byId('agent-connect').textContent = 'Disable live sharing';
      byId('agent-message').textContent = 'Local live sharing enabled. Click below to disable. Bridge availability is checked when connecting.';
    }
  });
});
