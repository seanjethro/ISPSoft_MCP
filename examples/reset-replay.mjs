// A complete MCP client run. Every displayed bit comes from a simulator observation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withSampleServer } from './sample-server.mjs';

const sample = '/workspace/sample_es2.isp';
const copy = '/workspace/reset.isp';
const pou_name = 'Prog0';
const program = 'LD X2\nRST M10';
const hash = bytes => 'isp:sha256:' + createHash('sha256').update(bytes).digest('hex');
const recording = readFileSync(new URL('./reset-session.jsonl', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).map(line => JSON.parse(line));
const recorded = tool => recording.filter(event => event.arguments?.tool === tool).map(event => event.result);

// The expected results are assertions, never substitutes for observed values.
const steps = corrected => Array.from({ length: 54 }, (_, index) => {
  const scan = index + 1;
  const bits = { X0: scan <= 50, X2: scan === 52 || scan === 53 };
  const expect = { ...bits, T0: scan === 50, M10: scan >= 50 && !(corrected && scan >= 52) };
  return { cycles: 1, bits, expect };
});

await withSampleServer(async (request, dir) => {
  const diskPath = path => join(dir, path.slice(1));
  let id = 1;
  async function call(tool, args, fields) {
    const reply = await request(++id, 'tools/call', {
      name: 'ispsoft_invoke', arguments: { tool, args, fields, max_tokens: 12000 },
    });
    const text = reply.content[0].text;
    const result = JSON.parse(text);
    assert.ok(!reply.isError && result.success !== false, tool + ' failed\n' + text);
    return result;
  }

  async function inspect(project_path, corrected) {
    const project = { project_path };
    const pou = await call('ispsoft_read_pou', { ...project, pou_name });
    assert.equal(pou.project_content_hash, hash(readFileSync(diskPath(project_path))));
    const check = await call('ispsoft_static_check_and_compile', project, ['compile_status']);
    assert.equal(check.compile_status, 'STATIC_CHECK_PASSED');
    const audit = await call('ispsoft_formal_static_proof', project, ['verdict', 'findings']);
    const { devices } = await call('ispsoft_project_cross_references', project, ['devices']);
    console.log(project_path, check.compile_status, '/ audit', audit.verdict);
    for (const f of audit.findings) console.log(' ', f.severity, f.symbol, f.rule);
    const findings = report => report.findings.map(f => f.rule + ' ' + f.symbol).sort();
    assert.deepEqual(findings(audit), findings(recorded('ispsoft_formal_static_proof')[Number(corrected)]));
    assert.deepEqual(findings(audit), corrected ? [] : [
      'FLOATING_OR_UNREFERENCED_IO X2', 'LATCH_WITHOUT_RESET M10',
    ]);
    assert.equal(audit.verdict, corrected ? 'PROVEN_CLEAN' : 'FAILED');
    assert.equal(devices.X2?.total_reads ?? 0, corrected ? 1 : 0);
    assert.equal(devices.M10.total_reads, 1);
    assert.equal(devices.M10.total_writes, corrected ? 2 : 1);
    console.log('  X2 reads', devices.X2?.total_reads ?? 0, ' / M10 writes', devices.M10.total_writes);
    return pou;
  }

  async function simulate(project_path, corrected) {
    const { session_id } = await call('ispsoft_sim_start', { project_path, scan_interval_ms: 100 });
    assert.ok(session_id);
    try {
      const sequence = steps(corrected);
      const trace = await call('ispsoft_sim_run_sequence', { session_id, steps: sequence });
      assert.equal(trace.status, 'SEQUENCE_PASSED');
      assert.equal(trace.results.length, sequence.length);
      return trace.results.map(({ scan_count, elapsed_ms, observed }, i) => {
        assert.equal(scan_count, i + 1);
        assert.equal(elapsed_ms, scan_count * 100);
        assert.deepEqual(observed, sequence[i].expect, 'Unexpected bits at scan ' + scan_count);
        return { scan_count, ...observed };
      });
    } finally {
      const end = await call('ispsoft_sim_control', { session_id, command: 'CLOSE' });
      assert.equal(end.status, 'SESSION_CLOSED');
    }
  }

  const original = await inspect(sample, false);
  const bytes = readFileSync(diskPath(sample));
  const before = await simulate(sample, false);
  console.log('\nProposed final rung in ' + pou_name + '\n' + program);
  const valid = await call('ispsoft_validate_il', { program, pou_name, model: 'ES2' });
  assert.equal(valid.valid, true);
  assert.equal(valid.network_count, 1);
  const edit = {
    project_path: sample, pou_name, in_place: false, output_path: copy,
    operations: [{ op: 'append', il_program: program }],
    expected_content_hash: original.project_content_hash,
  };
  const preview = await call('ispsoft_edit_ld_rungs', { ...edit, dry_run: true });
  assert.equal(preview.status, 'DRY_RUN_PASSED');
  assert.equal(preview.network_count, original.network_count + 1);
  assert.ok(!existsSync(diskPath(copy)));
  assert.deepEqual(readFileSync(diskPath(sample)), bytes);
  console.log(preview.status, original.network_count, '->', preview.network_count, 'networks');

  const saved = await call('ispsoft_edit_ld_rungs', { ...edit, dry_run: false });
  assert.equal(saved.status, 'GENERATED_UNCOMPILED');
  assert.equal(saved.candidate, copy);
  assert.equal(saved.backup, '/workspace/reset.before.isp');
  assert.deepEqual(readFileSync(diskPath(saved.backup)), bytes);
  const updated = await inspect(copy, true);
  assert.equal(updated.project_content_hash, saved.content_hash);
  assert.notEqual(saved.content_hash, original.project_content_hash);
  assert.equal(updated.network_count, preview.network_count);
  const networks = updated.sections.LD_NETWORKS;
  assert.deepEqual(networks.slice(0, -1), original.sections.LD_NETWORKS);
  assert.match(networks.at(-1), /NET_ACTIVE=TRUE[\s\S]*TYPE=1\r*\nDEV_NAME=X2\r*\n[\s\S]*TYPE=16\r*\nDEV_NAME=M10\r*\n/);
  const after = await simulate(copy, true);
  // The recorded assistant requested six checkpoints. Verify those excerpts
  // against the independent, scan-by-scan run before displaying the comparison.
  const traces = recorded('ispsoft_sim_run_sequence');
  assert.equal(traces.length, 2);
  traces.forEach(({ results }, i) => {
    const observed = results.map(({ scan_count, observed }) => ({ scan_count, ...observed }));
    assert.deepEqual(observed, [before, after][i].slice(-6), 'Recorded trace differs from simulator');
  });
  assert.deepEqual(readFileSync(diskPath(sample)), bytes);
  const reread = await call('ispsoft_read_pou', { project_path: sample, pou_name });
  assert.equal(reread.project_content_hash, original.project_content_hash);

  console.log('\nScan   X0   T0   X2   M10 original   M10 copy');
  const changes = [];
  before.forEach(({ scan_count, X0, T0, X2, M10 }, i) => {
    const { M10: fixed, ...inputs } = after[i];
    assert.deepEqual(inputs, { scan_count, X0, T0, X2 });
    if (M10 !== fixed) changes.push(scan_count);
    if (scan_count >= 49) {
      console.log('  ' + scan_count, '  ', +X0, '  ', +T0, '  ', +X2, '            ', +M10, '        ', +fixed);
    }
  });
  assert.deepEqual(changes, [52, 53, 54]);
  console.log('\nFirst difference at scan', changes[0], '• 100 ms per scan • both sessions closed');
  console.log('Original and backup match', original.project_content_hash);
  console.log('Copy read back           ', updated.project_content_hash);
  console.log('Temporary files only. Offline simulation, no native compile or hardware test.');
});
