// Opt-in Windows integration test. Only disposable copies enter the MCP workspace.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withSampleServer } from '../examples/sample-server.mjs';

const input = process.argv[2];
assert.ok(input && /\.isp$/i.test(input), 'Supply a local ISPSoft 3.24 ES2 project with an LD program (default Prog0).');
const original = readFileSync(input);
const companion = input.replace(/\.isp$/i, '.ini');
const ini = existsSync(companion) ? readFileSync(companion) : null;
const hash = bytes => 'isp:sha256:' + createHash('sha256').update(bytes).digest('hex');
const pou_name = process.argv[3] ?? 'Prog0';
const project_path = '/workspace/source.isp';
const program = 'LD X0\nOR X1\nSET M10\nLD X2\nRST M10\nLD M10\nOUT Y0';

await withSampleServer(async (request, dir) => {
  let id = 1;
  async function tool(name, args, fields) {
    const reply = await request(++id, 'tools/call', { name: 'ispsoft_invoke',
      arguments: { tool: 'ispsoft_' + name, args, fields, max_tokens: 12000 } });
    const data = JSON.parse(reply.content[0].text);
    assert.ok(!reply.isError && data.success !== false && !data.artifact_id, JSON.stringify(data));
    return data;
  }
  const path = p => join(dir, p.slice(1));
  const caps = await tool('get_capabilities', {}, ['operations']);
  const runtime = caps.operations.native_windows_ide_automation;
  assert.equal(runtime.status, 'AVAILABLE', JSON.stringify(runtime));
  writeFileSync(path(project_path), original, { flag: 'wx' });
  if (ini) writeFileSync(path('/workspace/source.ini'), ini, { flag: 'wx' });
  const source = await tool('read_pou', { project_path, pou_name });
  assert.equal(source.project_content_hash, hash(original));
  const args = { project_path, pou_name, program, model: 'ES2', expected_content_hash: hash(original),
    output_path: '/workspace/candidate.isp', in_place: false };
  assert.equal((await tool('validate_il', { program, pou_name, model: 'ES2' })).valid, true);
  assert.equal((await tool('write_ld_program', { ...args, dry_run: true })).status, 'DRY_RUN_PASSED');
  assert.equal(existsSync(path(args.output_path)), false);
  const saved = await tool('write_ld_program', args);
  assert.equal(saved.readback_verified, true);
  assert.deepEqual(readFileSync(path(saved.backup)), original);
  const candidate = readFileSync(path(saved.candidate));
  assert.equal(hash(candidate), saved.content_hash);
  const read = await tool('read_pou', { project_path: saved.candidate, pou_name });
  assert.equal(read.project_content_hash, saved.content_hash);
  const { session_id } = await tool('sim_start', { project_path: saved.candidate, scan_interval_ms: 50 });
  try {
    const run = await tool('sim_run_sequence', { session_id, steps: [
      { cycles: 1, bits: { X0: false, X1: true, X2: false }, expect: { M10: true, Y0: true } },
      { cycles: 1, bits: { X1: false }, expect: { M10: true, Y0: true } },
      { cycles: 1, bits: { X2: true }, expect: { M10: false, Y0: false } },
      { cycles: 1, bits: { X2: false }, expect: { M10: false, Y0: false } },
    ] });
    assert.equal(run.status, 'SEQUENCE_PASSED');
  } finally {
    await tool('sim_control', { session_id, command: 'CLOSE' });
  }
  for (const action of ['check', 'compile']) {
    const result = await tool('compile_and_check', {
      project_path: saved.candidate, expected_content_hash: saved.content_hash, action,
    });
    assert.equal(result.project_content_hash, saved.content_hash);
    assert.equal(result.evidence.diagnostics.errors, 0);
    assert.equal(result.evidence.diagnostics.warnings, 0);
    assert.equal(result.evidence.sidecars_restored, true);
    assert.equal(result.device_contacted, false);
    if (action === 'check') {
      assert.equal(result.vendor_check, 'PASSED');
      assert.equal(result.vendor_compile, 'NOT_RUN');
      assert.equal(result.readback_verified, false);
    } else {
      assert.equal(result.status, 'NATIVE_COMPILE_READBACK_VERIFIED');
      assert.equal(result.vendor_compile, 'PASSED');
      assert.equal(result.readback_verified, true);
      const pou = result.readback.programs.find(p => p.name === pou_name);
      assert.deepEqual(pou.networks.flatMap(n => n.il), program.split('\n'));
    }
    assert.deepEqual(readFileSync(path(saved.candidate)), candidate);
    assert.deepEqual(readFileSync(path(project_path)), original);
    assert.deepEqual(readFileSync(path(saved.backup)), original);
    if (ini) {
      assert.deepEqual(readFileSync(path('/workspace/candidate.ini')), ini);
      assert.deepEqual(readFileSync(path('/workspace/candidate.before.ini')), ini);
    }
    console.log(JSON.stringify({ status: result.status, hash: result.project_content_hash,
      evidence: result.evidence, readback: result.readback }, null, 2));
  }
}, { native: true });
assert.deepEqual(readFileSync(input), original);
if (ini) assert.deepEqual(readFileSync(companion), ini);
console.log('Source, saved candidate and rollback copies verified. No controller contacted.');
