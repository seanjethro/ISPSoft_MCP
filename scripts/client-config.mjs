// Print configuration to stdout. Never open or edit the user's client settings.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const client = process.argv[2];
const root = fileURLToPath(new URL('../', import.meta.url));
const command = process.execPath;
const args = [join(root, 'dist', 'stdio.js')];
const env = {
  ISPSOFT_WORK_DIR: join(root, 'workspace'),
  ISPSOFT_OT_SAFETY_DIR: join(root, '.ot_safety_state'),
  ISPSOFT_LIVE_PLC_WRITES_ENABLED: 'false',
};

if (!['codex', 'claude', 'cursor', 'vscode'].includes(client)) {
  console.error('Usage: npm run --silent config -- codex|claude|cursor|vscode');
  process.exitCode = 1;
} else if (!existsSync(args[0])) {
  console.error('Build the server first with npm run build.');
  process.exitCode = 1;
} else if (client === 'codex') {
  // JSON double-quoted strings also escape Windows paths for TOML basic strings.
  console.log('[mcp_servers.ispsoft]');
  console.log('command = ' + JSON.stringify(command));
  console.log('args = ' + JSON.stringify(args));
  console.log('\n[mcp_servers.ispsoft.env]');
  for (const [key, value] of Object.entries(env)) console.log(key + ' = ' + JSON.stringify(value));
} else {
  const server = { command, args, env };
  const config = client === 'vscode'
    ? { servers: { ispsoft: { type: 'stdio', ...server } } }
    : { mcpServers: { ispsoft: server } };
  console.log(JSON.stringify(config, null, 2));
}
