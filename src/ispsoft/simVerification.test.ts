import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildProjectFromBundle } from './authoring.js';
import {
  clearAllSimForces,
  controlSimulator,
  forceAndWriteSimulator,
  getSimCoverageReport,
  getWorkbenchSnapshot,
  manageBreakpoints,
  manageSimFatSuite,
  manageSimPlantTwin,
  manageSimSafetyInvariants,
  manageSimSnapshots,
  onlineEditSimulatorPou,
  reloadSimulatorSession,
  runSimModbusProbe,
  runSimPowerCycle,
  runSimSafetyAudit,
  startSimulatorSession,
} from './simulator.js';
import { executeMcpTool } from './tools.js';
import { resetWorkspaceMemoryCacheForTests, seedDefaultWorkspace, writeFileBuffer } from './workspace.js';

const prevWorkDir = process.env.ISPSOFT_WORK_DIR;
const simVerifyWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ispsoft-simverify-ws-'));

test.before(() => {
  process.env.ISPSOFT_WORK_DIR = simVerifyWorkDir;
  resetWorkspaceMemoryCacheForTests();
  seedDefaultWorkspace();
});

test.after(() => {
  resetWorkspaceMemoryCacheForTests();
  if (prevWorkDir === undefined) delete process.env.ISPSOFT_WORK_DIR;
  else process.env.ISPSOFT_WORK_DIR = prevWorkDir;
  fs.rmSync(simVerifyWorkDir, { recursive: true, force: true });
});

function createVerificationProject(pathSuffix: string, includeDoubleCoil = false): string {
  const projPath = `/workspace/test_verify_${pathSuffix}.isp`;
  const built = buildProjectFromBundle({
    model: 'ES2',
    retain_config: {
      zones: [
        { area: 'D', start: 200, end: 299 },
        { area: 'M', start: 500, end: 599 },
      ],
    },
    device_init: [{ device: 'D200', data_type: 'INT', value: 750, comment: 'Default setpoint' }],
    pous: [
      {
        name: 'Motor_LD',
        language: 'LD',
        pou_type: 'PRG',
        networks: [
          { il: ['LD X0', 'OR Y0', 'ANI X1', 'ANI X3', 'ANI Y1', 'OUT Y0'], label: 'MOTOR_SEAL' },
          { il: ['LD M1', 'ANI Y0', 'ANI X3', 'OUT Y1'], label: 'DRAIN_VALVE' },
          ...(includeDoubleCoil ? [{ il: ['LD X5', 'OUT Y0'], label: 'DUP_COIL' }] : []),
        ],
      },
      {
        name: 'Supervision_ST',
        language: 'ST',
        pou_type: 'PRG',
        code: [
          'IF D100 >= D200 THEN',
          '  M11 := TRUE;',
          'ELSE',
          '  M11 := FALSE;',
          'END_IF;',
          'IF X3 THEN',
          '  Y2 := TRUE;',
          'ELSE',
          '  Y2 := FALSE;',
          'END_IF;',
        ].join('\n'),
      },
      {
        name: 'Batch_SFC',
        language: 'SFC',
        pou_type: 'PRG',
        sfc: {
          steps: [
            { name: 'S0_IDLE', initial: true, actions: [] },
            { name: 'S1_RUN', initial: false, actions: [{ qualifier: 'N', code: 'M50 := TRUE;' }] },
          ],
          transitions: [
            { name: 'T0', from: ['S0_IDLE'], to: ['S1_RUN'], condition: 'Y0' },
            { name: 'T1', from: ['S1_RUN'], to: ['S0_IDLE'], condition: 'X1' },
          ],
        },
      },
    ],
  });
  writeFileBuffer(projPath, built.ispBytes, true);
  return projPath;
}

test('Virtual Plant Twin closed-loop physics, fault injection, and continuous safety invariants', () => {
  const projPath = createVerificationProject('plant_inv');
  const started = startSimulatorSession(projPath, 100);
  const sid = started.session_id;

  // Load Batch Tank preset
  const plantRes = manageSimPlantTwin(sid, {
    action: 'load_preset',
    preset_id: 'batch_tank',
    apply_suggested_invariants: true,
  });
  assert.equal(plantRes.success, true);
  assert.equal(plantRes.plant?.enabled, true);
  assert.equal(plantRes.plant?.preset_id, 'batch_tank');

  // Start fill pump X0 -> Y0 -> closed-loop plant should raise D20 level
  forceAndWriteSimulator(sid, { bits: { X0: true, X1: false } });
  controlSimulator(sid, 'STEP', 10);
  const afterFill = getWorkbenchSnapshot(sid);
  assert.equal(afterFill.bits['Y0'], true);
  assert.ok((afterFill.words['D20'] ?? 0) > 100, `Expected D20 to rise during fill, got ${afterFill.words['D20']}`);

  // Inject wire_break fault on D20 -> D20 must drop to 0
  manageSimPlantTwin(sid, {
    action: 'inject_fault',
    fault: {
      id: 'f_wire_break',
      name: 'Level Transmitter Wire Break',
      target_addr: 'D20',
      kind: 'wire_break',
      enabled: true,
    },
  });
  controlSimulator(sid, 'STEP', 2);
  const afterFault = getWorkbenchSnapshot(sid);
  assert.equal(afterFault.words['D20'] ?? 0, 0);

  // Clear faults and test continuous safety invariant auto-stop
  manageSimPlantTwin(sid, { action: 'clear_faults' });
  manageSimSafetyInvariants(sid, {
    action: 'add',
    id: 'inv_no_both',
    name: 'No Simultaneous Fill & Drain',
    expression: '!(Y0 && Y1)',
    severity: 'critical',
    stop_on_violation: true,
    enabled: true,
  });

  // Force both Y0 and Y1 ON to trigger the continuous invariant violation
  forceAndWriteSimulator(sid, { force_bits: { Y0: true, Y1: true } });
  controlSimulator(sid, 'STEP', 1);
  const afterViol = getWorkbenchSnapshot(sid);
  const rule = afterViol.invariants.find((r) => r.id === 'inv_no_both');
  assert.ok(rule && rule.violation_count >= 1, 'Expected safety invariant violation count >= 1');
  assert.equal(afterViol.mode, 'STOP', 'Expected simulator to auto-stop on critical invariant violation');

  clearAllSimForces(sid);
  controlSimulator(sid, 'CLOSE');
});

test('Logic coverage tracking and Pre-Download Double-Coil Static Audit', () => {
  const cleanProj = createVerificationProject('cov_clean', false);
  const sClean = startSimulatorSession(cleanProj, 100);
  forceAndWriteSimulator(sClean.session_id, { bits: { X0: true, X3: false } });
  controlSimulator(sClean.session_id, 'STEP', 3);

  const cov = getSimCoverageReport(sClean.session_id);
  assert.equal(cov.success, true);
  assert.ok(cov.coverage_percent > 0, `Expected positive coverage, got ${cov.coverage_percent}`);
  assert.ok(cov.breakdown.ld_rungs.energized >= 1);
  assert.ok(cov.breakdown.sfc_steps.covered >= 2, 'Expected SFC S0 -> S1 transition covered when Y0 energized');

  const cleanAudit = runSimSafetyAudit(sClean.session_id);
  assert.equal(cleanAudit.double_coils.length, 0);

  // Double-coil detection
  const dirtyProj = createVerificationProject('cov_double_coil', true);
  const sDirty = startSimulatorSession(dirtyProj, 100);
  const dirtyAudit = runSimSafetyAudit(sDirty.session_id);
  assert.ok(
    dirtyAudit.double_coils.some((d) => d.address === 'Y0'),
    'Expected double-coil audit to catch duplicate OUT Y0',
  );
  assert.equal(dirtyAudit.ready_for_download, false);

  controlSimulator(sClean.session_id, 'CLOSE');
  controlSimulator(sDirty.session_id, 'CLOSE');
});

test('Time-travel snapshots, Warm/Cold restart retain audit, and Live Modbus FC01-FC16 probe', () => {
  const projPath = createVerificationProject('snap_retain_modbus');
  const sid = startSimulatorSession(projPath, 100).session_id;

  // Write retained D200=888 and non-retained D10=123
  forceAndWriteSimulator(sid, { words: { D200: 888, D10: 123 }, bits: { M500: true, M1: true } });
  manageSimSnapshots(sid, { action: 'capture', name: 'before_cycle' });

  // Warm restart must preserve D200 and M500 while clearing D10 and M1
  const warm = runSimPowerCycle(sid, 'WARM');
  assert.equal(warm.audit.mode, 'WARM');
  assert.ok(warm.audit.retained_count >= 1);
  const wbWarm = getWorkbenchSnapshot(sid);
  assert.equal(wbWarm.words['D200'], 888);
  assert.equal(wbWarm.words['D10'] ?? 0, 0);
  assert.equal(wbWarm.bits['M500'], true);

  manageSimSnapshots(sid, { action: 'capture', name: 'after_warm' });
  const diffRes = manageSimSnapshots(sid, { action: 'diff', from_name: 'before_cycle', to_name: 'after_warm' });
  assert.ok(diffRes.diff);

  // Restore snapshot brings back D10=123
  manageSimSnapshots(sid, { action: 'restore', name: 'before_cycle' });
  assert.equal(getWorkbenchSnapshot(sid).words['D10'], 123);

  // Cold restart clears D10
  const cold = runSimPowerCycle(sid, 'COLD');
  assert.equal(cold.audit.mode, 'COLD');
  assert.equal(getWorkbenchSnapshot(sid).words['D10'] ?? 0, 0);

  // Live Modbus Probe: FC06 write D200=654, FC03 readback, FC05 write M20=1, FC01 readback
  const mbWrite = runSimModbusProbe(sid, { action: 'probe', function_code: 6, device: 'D200', value: 654 }) as Record<string, unknown>;
  assert.equal(mbWrite.success, true);
  const mbRead = runSimModbusProbe(sid, { action: 'probe', function_code: 3, device: 'D200', count: 1 }) as Record<string, unknown>;
  assert.equal(mbRead.success, true);
  assert.deepEqual(mbRead.values, [654]);

  const mbCoilW = runSimModbusProbe(sid, { action: 'probe', function_code: 5, device: 'M20', value: 1 }) as Record<string, unknown>;
  assert.equal(mbCoilW.success, true);
  const mbCoilR = runSimModbusProbe(sid, { action: 'probe', function_code: 1, device: 'M20', count: 1 }) as Record<string, unknown>;
  assert.equal(mbCoilR.success, true);
  assert.deepEqual(mbCoilR.values, [true]);

  controlSimulator(sid, 'CLOSE');
});

test('FAT and sequence scans respect breakpoints and stop-on-violation rules', () => {
  const session_id = startSimulatorSession(createVerificationProject('scan_stops')).session_id;
  try {
    manageBreakpoints(session_id, 'add', { expr: 'TRUE', id: 'pause' });
    const steps = [{ action: 'step', cycles: 5 }, { action: 'step_until', condition: 'FALSE', max_cycles: 4 }];
    const fat = executeMcpTool('ispsoft_sim_fat_suite', {
      session_id, action: 'run', suite: { scenarios: [{ steps }] },
    }).result as { scenario_results: Array<{ step_results: Array<{ error: string; scan_count: number }> }> };
    const [fixed, until] = fat.scenario_results[0].step_results;
    assert.match(fixed.error, /1 of 5 scans/);
    assert.equal(until.scan_count, 2);
    assert.match(until.error, /pause/);

    manageBreakpoints(session_id, 'clear');
    manageSimSafetyInvariants(session_id, {
      action: 'add', name: 'stop here', expression: 'FALSE', stop_on_violation: true,
    });
    const sequence = executeMcpTool('ispsoft_sim_run_sequence', {
      session_id, steps: [{ step_until: 'FALSE', max_cycles: 5 }, { cycles: 1 }], stop_on_failure: true,
    });
    assert.equal(sequence.steps_run, 1);
    assert.equal(sequence.scan_count, 3);
    assert.match(JSON.stringify(sequence.results), /stop here/);
    const finalScan = executeMcpTool('ispsoft_sim_run_sequence', { session_id, steps: [{ cycles: 1 }] });
    assert.equal(finalScan.success, false);
  } finally {
    controlSimulator(session_id, 'CLOSE');
  }
});

test('empty sequences and missing checks cannot pass as completed tests', () => {
  const session_id = startSimulatorSession('/workspace/sample_es2.isp').session_id;
  try {
    for (const steps of [[], [{}], [{ cycles: -1 }], [{ step_until: '' }], [{ expect: {} }], [{ step_until: 'TRUE', max_cycles: 0 }]]) {
      const sequence = executeMcpTool('ispsoft_sim_run_sequence', { session_id, steps });
      assert.equal(sequence.success, false, JSON.stringify(steps));
    }
    for (const scenarios of [[], [{ steps: [] }]]) {
      const fat = executeMcpTool('ispsoft_sim_fat_suite', { session_id, action: 'run', suite: { scenarios } });
      assert.equal(fat.success, false, JSON.stringify(scenarios));
    }
    const steps = ['asset', 'assert', 'step_until', 'force', 'write', 'inject_fault', 'trigger_interrupt', 'load_plant_preset']
      .map(action => ({ action }));
    const fat = executeMcpTool('ispsoft_sim_fat_suite', {
      session_id, action: 'run', suite: { scenarios: [{ steps }] },
    }).result as { passed: boolean; scenario_results: Array<{ steps_passed: number }> };
    assert.equal(fat.passed, false);
    assert.equal(fat.scenario_results[0].steps_passed, 0);
  } finally {
    controlSimulator(session_id, 'CLOSE');
  }
});

test('FAT and sequences reject unknown devices and wrong bit or word types', () => {
  const session_id = startSimulatorSession('/workspace/sample_es2.isp').session_id;
  try {
    const steps = [
      { action: 'assert', expect: { INVALID: false } },
      { action: 'assert', expect: { INVALID: 0 } },
      { action: 'assert', expect: { X8: false } },
      { action: 'assert', expect: { D0: false } },
      { action: 'assert', expect: { M0: 0 } },
      { action: 'write', bits: { INVALID: true } },
      { action: 'force', words: { INVALID: 123 } },
    ];
    const fat = executeMcpTool('ispsoft_sim_fat_suite', {
      session_id, action: 'run', suite: { scenarios: [{ steps }] },
    }).result as { passed: boolean; scenario_results: Array<{ steps_passed: number }> };
    assert.equal(fat.passed, false);
    assert.equal(fat.scenario_results[0].steps_passed, 0);
    for (const { action, ...step } of steps) {
      const result = executeMcpTool('ispsoft_sim_run_sequence', { session_id, steps: [step] });
      assert.equal(result.success, false, JSON.stringify(step));
    }
    const expect = { X10: false, D50: 0, 'D50.2': false, 'T0.Q': false, 'T0.PV': 0 };
    assert.equal(executeMcpTool('ispsoft_sim_run_sequence', { session_id, steps: [{ expect }] }).success, true);
  } finally {
    controlSimulator(session_id, 'CLOSE');
  }
});

test('FAT sign-off requires a completed run for the current simulator program', () => {
  const session_id = startSimulatorSession('/workspace/sample_es2.isp').session_id;
  const tool = (action: string, suite?: unknown) => executeMcpTool('ispsoft_sim_fat_suite', {
    session_id, action, suite, save_to_workspace: false,
  });
  const suite = { id: 'check', name: 'Check', scenarios: [{ id: 's', name: 'S', steps: [{ action: 'step', cycles: 1 }] }] };
  try {
    assert.equal(tool('report').verdict, 'FAIL');
    assert.equal(tool('run', suite).success, true);
    assert.match(String(tool('report').verdict), /^PASS/);
    onlineEditSimulatorPou(session_id, { pouName: 'Prog0', ilCode: 'LD X0\nOUT Y0', persistToDisk: false });
    assert.equal(tool('report').verdict, 'FAIL');
    assert.equal(tool('run', suite).success, true);
    reloadSimulatorSession(session_id);
    assert.equal(tool('report').verdict, 'FAIL');
    assert.equal(tool('run', suite).success, true);
    assert.equal(tool('run', { scenarios: [] }).success, false);
    assert.equal(tool('report').verdict, 'FAIL');
  } finally {
    controlSimulator(session_id, 'CLOSE');
  }
});

test('Automated FAT suite, portable .fat.json persistence, HTML-escaped sign-off report, and MCP tool parity', () => {
  const projPath = createVerificationProject('fat_mcp');
  const sid = startSimulatorSession(projPath, 100).session_id;

  // Save & Run via MCP tool (verifies full MCP parity)
  const saved = executeMcpTool('ispsoft_sim_fat_suite', {
    session_id: sid,
    action: 'save',
    file_name: 'ci_commissioning_suite',
  });
  assert.equal(saved.success, true);
  assert.ok(String(saved.path).endsWith('.fat.json'));

  const runRes = executeMcpTool('ispsoft_sim_fat_suite', {
    session_id: sid,
    action: 'run',
    suite_path: String(saved.path),
  });
  assert.equal(runRes.success, true);

  // Generate sign-off report with XSS attempt in engineer_name to verify strict HTML escaping
  const report = manageSimFatSuite(sid, {
    action: 'report',
    engineer_name: 'Alice <script>alert(1)</script>',
    notes: 'Verified "all" & passed',
    save_to_workspace: true,
  }) as { success: boolean; html?: string; saved_paths?: { html: string; json: string; csv: string } };
  assert.equal(report.success, true);
  assert.ok(report.html && !report.html.includes('<script>alert(1)</script>'), 'Report HTML must escape engineer_name');
  assert.ok(report.html && report.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(report.saved_paths?.html.endsWith('.html'));
  assert.ok(report.saved_paths?.json.endsWith('.json'));
  assert.ok(report.saved_paths?.csv.endsWith('.csv'));

  controlSimulator(sid, 'CLOSE');
});

test('Headless HTTP MCP API + Live SSE Stream receives MCP events (zero Web UI)', async () => {
  const { app } = await import('../../server.js');
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Even with Accept: text/html, GET / must return pure headless JSON MCP manifest (Web UI deleted)
    const manifestRes = await fetch(`${baseUrl}/`, { headers: { Accept: 'text/html' } });
    assert.equal(manifestRes.status, 200);
    assert.ok(String(manifestRes.headers.get('content-type') ?? '').includes('application/json'));
    const manifest = (await manifestRes.json()) as { protocol?: string; mode?: string; toolCount?: number; exposedToolCount?: number };
    assert.equal(manifest.protocol, 'mcp');
    assert.equal(manifest.mode, 'headless-agent-only');
    assert.equal(manifest.toolCount, 103);
    assert.equal(manifest.exposedToolCount, 5);

    // Start simulator session purely via MCP tool over REST
    const projPath = createVerificationProject('headless_sse');
    const startRes = await fetch(`${baseUrl}/api/tools/ispsoft_sim_start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_path: projPath, scan_interval_ms: 100 }),
    });
    assert.equal(startRes.status, 200);
    const startJson = (await startRes.json()) as { session_id: string };
    assert.ok(startJson.session_id);

    // Open SSE stream and verify live event delivery when an MCP tool modifies the same session
    const sseController = new AbortController();
    const ssePromise = (async () => {
      const resp = await fetch(`${baseUrl}/api/sim/events?session_id=${encodeURIComponent(startJson.session_id)}`, {
        signal: sseController.signal,
      });
      assert.equal(resp.status, 200);
      const reader = resp.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      setTimeout(() => {
        executeMcpTool('ispsoft_sim_modbus_probe', {
          session_id: startJson.session_id,
          action: 'probe',
          function_code: 6,
          device: 'D200',
          value: 777,
        });
      }, 60);
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        if (buf.includes('modbus_probe') && buf.includes('D200')) {
          sseController.abort();
          return buf;
        }
      }
      return buf;
    })();

    const sseData = await ssePromise;
    assert.ok(sseData.includes('event: connected'));
    assert.ok(sseData.includes('event: sim_event'));
    assert.ok(sseData.includes('modbus_probe'));

    controlSimulator(startJson.session_id, 'CLOSE');
  } finally {
    server.close();
  }
});
