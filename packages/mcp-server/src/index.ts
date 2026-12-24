#!/usr/bin/env node
import { createRequire } from 'node:module';
import nodePath from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { Bridge } from './bridge.js';
import { TerminalRelay } from './relay/server.js';
import { registerTools } from './tools.js';

// Single source of truth: packages/mcp-server/package.json (also shipped next to
// dist/ in the release zip).
const pkg = createRequire(import.meta.url)('../package.json') as { version?: string };

let loaded: ReturnType<typeof loadConfig>;
try {
  loaded = loadConfig();
} catch (e: any) {
  console.error(`[web-shell-mcp] ${e?.message || e}`);
  process.exit(1);
}
const { config, path } = loaded;
const bridge = new Bridge(config.port, config.token);
let mode: string;
try {
  mode = await bridge.start();
} catch (e: any) {
  console.error(`[web-shell-mcp] failed to start bridge on 127.0.0.1:${config.port}: ${e?.message || e}`);
  process.exit(1);
}
if (mode === 'proxy') {
  console.error(`[web-shell-mcp] another server instance already owns ws://127.0.0.1:${config.port}; attached as proxy`);
} else {
  console.error(`[web-shell-mcp] bridge listening on ws://127.0.0.1:${config.port}`);
}
console.error(`[web-shell-mcp] config: ${path} — paste port + token into the extension popup settings`);

// Loopback SSH relay: mirrors the first confirmed web terminal (or the session
// named by the SSH username) to any local SSH client. Only the owner process
// listens; proxies skip it because the owner already holds the port.
let relay: TerminalRelay | null = null;
if (mode === 'primary' && config.relayEnabled) {
  relay = new TerminalRelay({
    port: config.relayPort,
    token: config.token,
    hostKeyPath: nodePath.join(nodePath.dirname(path), 'relay_host_key'),
    bridge,
    log: (line) => console.error(`[web-shell-mcp] ${line}`),
  });
  try {
    const info = await relay.start();
    console.error(`[web-shell-mcp] ssh relay listening on ssh://relay@127.0.0.1:${info.port}`);
  } catch (e: any) {
    console.error(`[web-shell-mcp] ssh relay disabled: ${e?.message || e}`);
    relay = null;
  }
} else if (mode === 'primary') {
  console.error('[web-shell-mcp] ssh relay disabled by config (relayEnabled=false)');
}
bridge.setRelayInfo(() => relay?.info() ?? { enabled: false, port: config.relayPort, clients: 0 });
// A browser may have connected between bridge start and relay start, so push
// the final state instead of relying only on the welcome-time message.
bridge.broadcastRelayInfo();

// --relay-only / WSM_RELAY_ONLY=1 runs the bridge and SSH relay without the MCP
// stdio server, so the relay works with local SSH clients alone.
const relayOnly = process.argv.includes('--relay-only') || process.env.WSM_RELAY_ONLY === '1';

const shutdown = () => {
  try {
    relay?.stop();
  } catch {}
  try {
    bridge.close();
  } catch {}
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

if (relayOnly) {
  console.error('[web-shell-mcp] relay-only mode: no MCP stdio; bridge + SSH relay are running');
} else {
  const server = new McpServer(
    { name: 'web-shell-mcp', version: pkg.version ?? '0.0.0' },
    {
      instructions:
        'Drives shell sessions inside web-based terminals (web bastion hosts, ttyd, etc.) through a browser extension. Workflow: call list_sessions to get a session id; read_screen to see the current screen; run_command to execute a shell command and get its output + exit code; send_input for interactive prompts (password prompts, pagers, vim, Ctrl+C); wait_for to wait for output patterns. Prefer run_command over raw keystrokes. When a session reports alt_screen=true, a full-screen program is open.',
    }
  );
  registerTools(server, bridge);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[web-shell-mcp] MCP stdio ready');

  // If the MCP client closes our stdin, exit so the bridge port is released.
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  process.stdin.on('error', shutdown);
}
