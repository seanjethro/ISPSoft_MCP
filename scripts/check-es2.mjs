// Exercise the compiled stdio gateway against an isolated workspace. The
// simulator, FAT runner, combined verifier and saved reports must agree.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withSampleServer } from '../examples/sample-server.mjs';

const sha = bytes => 'isp:sha256:' + createHash('sha256').update(bytes).digest('hex');
const sample = '/workspace/sample_es2.isp';
const active = '/workspace/active.isp';
const inactive = '/workspace/disabled.isp';
const impossible = '/workspace/impossible.isp';
const pou_name = 'Prog0';

const suite = {
  schema_version: '1.0.0', id: 'es2_button', name: 'Reset after timer drops',
  scenarios: [{
    id: 'X2_clears_M10', name: 'X2 must clear M10 on both scans and stay clear after release',
    steps: [
      { action: 'cold_reset' },
      { action: 'write', bits: { X0: true, X2: false } },
      { action: 'step_until', condition: 'T0', max_cycles: 150, expect: { M10: true, T0: true } },
      { action: 'write', bits: { X0: false } },
      { action: 'step', cycles: 1, expect: { T0: false, M10: true } },
      { action: 'write', bits: { X2: true } },
      { action: 'step', cycles: 1, expect: { X2: true, M10: false } },
      { action: 'step', cycles: 1, expect: { X2: true, M10: false } },
      { action: 'write', bits: { X2: false } },
      { action: 'step', cycles: 1, expect: { X2: false, M10: false } },
    ],
  }],
};

await withSampleServer(async (request, dir) => {
  let id = 1;
  const path = p => join(dir, p.slice(1));
  const bytes = p => readFileSync(path(p));
  async function tool(name, args, fields, allowError = false) {
    const reply = await request(++id, 'tools/call', { name: 'ispsoft_invoke',
      arguments: { tool: 'ispsoft_' + name, args, fields, max_tokens: 12000 } });
    const data = JSON.parse(reply.content[0].text);
    if (!allowError) {
      assert.ok(!reply.isError && data.success !== false && !data.artifact_id, name + ' ' + JSON.stringify(data));
    }
    return data;
  }
  const read = project_path => tool('read_pou', { project_path, pou_name });
  const baseline = bytes(sample);
  const verified = args => tool('autonomous_verify_loop', { generate_handover_on_pass: true, ...args }, [
    'ready_for_field_commissioning', 'offline_verification_passed', 'verdict', 'stages',
    'defects', 'blocking_defect_count', 'handover_pack', 'project_content_hash',
  ]);
  const caps = await tool('get_capabilities', {}, ['operations']);
  assert.notEqual(caps.operations.native_windows_ide_automation.status, 'AVAILABLE');
  const checked = await tool('compile_and_check', { project_path: sample }, undefined, true);
  assert.equal(checked.success, false);
  assert.equal(checked.vendor_compile, 'NOT_RUN');
  assert.equal(checked.readback_verified, false);

  async function edit(project_path, output_path, operation) {
    const original = bytes(project_path);
    const expected_content_hash = (await read(project_path)).project_content_hash;
    assert.equal(expected_content_hash, sha(original));
    if (operation.il_program) {
      const validation = await tool('validate_il', { program: operation.il_program, pou_name, model: 'ES2' });
      assert.equal(validation.valid, true);
    }
    const args = { project_path, output_path, pou_name, operations: [operation], in_place: false, expected_content_hash };
    const dry = await tool('edit_ld_rungs', { ...args, dry_run: true });
    assert.equal(dry.status, 'DRY_RUN_PASSED');
    assert.equal(existsSync(path(output_path)), false);
    const out = await tool('edit_ld_rungs', args);
    assert.deepEqual(bytes(project_path), original);
    assert.deepEqual(bytes(out.backup), original);
    const saved = await read(output_path);
    assert.equal(saved.project_content_hash, sha(bytes(output_path)));
    assert.equal(saved.project_content_hash, out.content_hash);
    assert.equal(saved.network_count, dry.network_count);
    return saved;
  }

  await edit(sample, active, { op: 'append', il_program: 'LD X2\nRST M10' });
  const off = await edit(active, inactive, { op: 'set_active', network_index: 4, active: false });
  await edit(sample, impossible, { op: 'append', il_program: 'LD X2\nANI X2\nRST M10' });

  async function simulate(project_path, scan_interval_ms, run) {
    const { session_id } = await tool('sim_start', { project_path, scan_interval_ms });
    try {
      return await run(session_id);
    } finally {
      const closed = await tool('sim_control', { session_id, command: 'CLOSE' });
      assert.equal(closed.status, 'SESSION_CLOSED');
    }
  }

  for (const [project_path, overlap, expected] of [
    [sample, false, '011111'], [active, false, '011000'], [inactive, false, '011111'],
    [impossible, false, '011111'], [active, true, '011001'],
  ]) {
    const audit = await tool('formal_static_proof', { project_path }, ['verdict', 'findings']);
    assert.equal(audit.verdict, project_path === active ? 'PROVEN_CLEAN' : 'FAILED');
    const rules = audit.findings.map(f => f.rule);
    assert.equal(rules.includes('LATCH_WITHOUT_RESET'), project_path !== active);
    assert.equal(rules.includes('UNREACHABLE_RUNG'), project_path === impossible);
    const xref = await tool('project_cross_references', { project_path }, ['devices']);
    assert.equal(xref.devices.X2?.total_reads ?? 0, project_path === active ? 1 : project_path === impossible ? 2 : 0);
    await simulate(project_path, 100, async session_id => {
      const steps = Array.from({ length: 6 }, (_, i) => {
        const X0 = overlap || i < 2, X2 = i === 3 || i === 4;
        return { cycles: i === 0 ? 49 : 1, bits: { X0, X2 },
          expect: { X0, X2, T0: i === 1 || (overlap && i > 1), M10: expected[i] === '1' } };
      });
      const test = await tool('sim_run_sequence', { session_id, steps, stop_on_failure: false });
      assert.equal(test.status, 'SEQUENCE_PASSED');
      assert.deepEqual(test.results.map(r => r.scan_count), [49, 50, 51, 52, 53, 54]);
      assert.equal(test.results.map(r => +r.observed.M10).join(''), expected);
    });
  }

  function checkPack(pack, status) {
    const manifest = JSON.parse(bytes(pack.manifest_path));
    const html = bytes(pack.files.commissioning_certificate_html).toString('utf8');
    assert.equal(manifest.project_content_hash, sha(bytes(manifest.project_path)));
    for (const data of [pack, manifest]) {
      assert.equal(data.ready_for_field_commissioning, false);
      assert.equal(data.offline_verification, status);
    }
    assert.ok(html.includes('Offline verification ' + status));
    assert.ok(html.includes('HOLD - FIELD APPROVAL REQUIRED'));
    assert.doesNotMatch(html, /READY FOR FIELD COMMISSIONING|0\/0 PASSED/);
    return manifest.verification_status;
  }

  for (const [project_path, verify] of [[sample, true], [sample, false], [active, true], [inactive, true]]) {
    const pack = await tool('generate_commissioning_pack', {
      project_path, include_live_verification: verify, output_dir: '/workspace/reports/test-' + id,
    });
    const checks = checkPack(pack, !verify || project_path === active ? 'INCOMPLETE' : 'FAILED');
    assert.equal(checks.fat, 'NOT_RUN');
    if (!verify) assert.ok(Object.values(checks).every(value => value === 'NOT_RUN'));
  }

  for (const project_path of [active, inactive, impossible]) {
    const { saved, result } = await simulate(project_path, 50, async session_id => {
      const saved = await tool('sim_fat_suite', { action: 'save', session_id, suite, file_name: 'reset_' + id });
      const direct = await tool('sim_fat_suite', { action: 'run', session_id, suite_path: saved.path });
      return { saved, result: direct.result };
    });
    const combined = await verified({ project_path, fat_suite_path: saved.path });
    const fat = combined.stages.fat_suite;
    assert.equal(combined.project_content_hash, sha(bytes(project_path)));
    assert.equal(combined.ready_for_field_commissioning, false);
    assert.equal(result.passed, project_path === active);
    assert.equal(combined.offline_verification_passed, result.passed);
    assert.equal(fat.total, 1);
    assert.equal(fat.passed, result.scenarios_passed);
    assert.equal(fat.failed, result.passed ? 0 : 1);
    assert.equal(combined.stages.coverage_pct, result.coverage_percent);
    assert.equal(result.coverage_percent, result.passed ? 100 : 87.5);
    if (result.passed) {
      assert.equal(combined.verdict, 'OFFLINE_PASSED');
      assert.match(checkPack(combined.handover_pack, 'PASSED').fat, /1\/1 PASSED/);
    } else {
      const failures = result.scenario_results[0].step_results.filter(s => !s.passed);
      assert.deepEqual(failures.map(s => s.scan_count), [102, 103, 104]);
      assert.deepEqual(fat.scenarios[0].failed_steps.map(s => s.scan_count), [102, 103, 104]);
      assert.match(fat.scenarios[0].error, /M10 expected false, observed true/);
      assert.ok(combined.defects.some(d => d.rule === 'FAT_SCENARIO_FAILED'));
      assert.ok(combined.blocking_defect_count > 0);
      assert.ok(!combined.handover_pack);
    }
    console.log(project_path, combined.verdict, fat.passed + '/' + fat.total, result.coverage_percent + '%');
  }

  // Fail only the application assertion on otherwise clean logic. Static
  // findings in the two broken projects must not mask a dropped FAT failure.
  const wrong = structuredClone(suite);
  wrong.scenarios[0].steps.at(-1).expect.M10 = true;
  const failing = await simulate(active, 50, session_id => tool('sim_fat_suite', {
    action: 'save', session_id, suite: wrong, file_name: 'failing_expectation',
  }));
  const rejected = await verified({ project_path: active, fat_suite_path: failing.path });
  assert.equal(rejected.stages.static_proof.verdict, 'PROVEN_CLEAN');
  assert.equal(rejected.stages.fat_suite.failed, 1);
  assert.equal(rejected.offline_verification_passed, false);
  assert.ok(rejected.defects.some(d => d.rule === 'FAT_SCENARIO_FAILED' && d.severity === 'CRITICAL'));
  assert.ok(!rejected.handover_pack);

  for (const options of [{ run_power_cycle_retain_audit: false }, { run_adversarial_fuzz: false }, { min_coverage_pct: 100 }]) {
    const result = await verified({ project_path: active, ...options });
    assert.equal(result.offline_verification_passed, false);
    assert.equal(result.ready_for_field_commissioning, false);
    assert.ok(!result.handover_pack);
    if (options.min_coverage_pct) {
      assert.ok(result.defects.some(d => d.rule === 'LOW_COVERAGE'));
      assert.ok(result.blocking_defect_count > 0);
    } else assert.equal(result.verdict, 'VERIFICATION_INCOMPLETE');
  }

  // Save from an independent editor, bypassing the MCP process completely.
  copyFileSync(path(active), path(inactive));
  const latest = sha(bytes(inactive));
  assert.notEqual(latest, off.project_content_hash);
  const args = { project_path: inactive, output_path: '/workspace/preview.isp', pou_name,
    expected_content_hash: off.project_content_hash, operations: [{ op: 'set_active', network_index: 4, active: true }] };
  for (const options of [{ dry_run: true }, { dry_run: false }, { in_place: true }]) {
    const stale = await tool('edit_ld_rungs', { ...args, ...options }, undefined, true);
    assert.equal(stale.status, 'REJECTED_BEFORE_WRITE');
    assert.equal(stale.current_content_hash, latest);
    assert.equal(existsSync(path(args.output_path)), false);
    assert.equal(existsSync(path('/workspace/preview.before.isp')), false);
    assert.equal(sha(bytes(inactive)), latest);
  }
  assert.equal((await read(inactive)).project_content_hash, latest);
  assert.deepEqual(bytes(sample), baseline);
  console.log('ES2 scan traces, reports, coverage, skipped stages and stale writes verified.');
});
