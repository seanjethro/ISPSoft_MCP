import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export async function withSampleServer(run, { native = false } = {}) {
  // A new working directory gives every run the original sample and separate safety state.
  const dir = mkdtempSync(join(tmpdir(), 'ispsoft-example-'));
  const server = spawn(process.execPath, [fileURLToPath(new URL('../dist/stdio.js', import.meta.url))], {
    cwd: dir,
    env: {
      ...process.env,
      ISPSOFT_NATIVE_ENABLED: String(native),
      ISPSOFT_WORK_DIR: join(dir, 'workspace'),
      ISPSOFT_OT_SAFETY_DIR: join(dir, 'safety'),
      ISPSOFT_LIVE_PLC_WRITES_ENABLED: 'false',
      ISPSOFT_MCP_TOOL_MODE: 'gateway',
      // Keep the 54 individual scan observations inline in this isolated process.
      ISPSOFT_MCP_MAX_RESPONSE_TOKENS: '12000',
    },
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: native ? 480000 : 30000,
  });
  const closed = once(server, 'close');
  const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  async function request(id, method, params) {
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    if (id === undefined) return;
    const line = await lines.next();
    assert.ok(!line.done, 'No MCP reply. Run npm run build first.');
    const reply = JSON.parse(line.value);
    assert.equal(reply.id, id);
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  }
  try {
    await request(1, 'initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'reset-check', version: '1' },
    });
    await request(undefined, 'notifications/initialized', {});
    await run(request, dir);
  } finally {
    server.stdin.end();
    await closed;
    rmSync(dir, { recursive: true, force: true });
  }
}
