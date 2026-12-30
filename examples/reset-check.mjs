// A minimal MCP client for the README example. Run after npm run build.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { withSampleServer } from './sample-server.mjs';

const project = { project_path: '/workspace/sample_es2.isp' };
const session_id = '$steps.sim.session_id';

// Hold X0 for 50 simulated scans, release it, then pulse the input labeled Reset.
const sequence = [
  { cycles: 49, bits: { X0: true },  expect: { X0: true,  T0: false, X2: false, M10: false } },
  { cycles: 1,                       expect: { X0: true,  T0: true,  X2: false, M10: true } },
  { cycles: 1,  bits: { X0: false }, expect: { X0: false, T0: false, X2: false, M10: true } },
  { cycles: 1,  bits: { X2: true },  expect: { X0: false, T0: false, X2: true,  M10: true } },
  { cycles: 1,                       expect: { X0: false, T0: false, X2: true,  M10: true } },
  { cycles: 1,  bits: { X2: false }, expect: { X0: false, T0: false, X2: false, M10: true } },
];
const steps = [
  { tool: 'ispsoft_static_check_and_compile', args: project, fields: ['compile_status'] },
  { tool: 'ispsoft_formal_static_proof', args: project, fields: ['findings'] },
  { tool: 'ispsoft_sim_start', id: 'sim', args: { ...project, scan_interval_ms: 100 } },
  { tool: 'ispsoft_sim_run_sequence', args: { session_id, steps: sequence } },
  { tool: 'ispsoft_sim_control', args: { session_id, command: 'CLOSE' } },
];

await withSampleServer(async request => {
  const reply = await request(2, 'tools/call', {
    name: 'ispsoft_run_batch', arguments: { steps, return_mode: 'all', stop_on_error: false },
  });
  const batch = JSON.parse(reply.content[0].text);
  assert.ok(batch.success, reply.content[0].text);
  const [check, audit, , trace, end] = batch.steps.map(step => step.result);
  assert.equal(check.compile_status, 'STATIC_CHECK_PASSED');
  assert.ok(audit.findings.some(f => f.rule === 'LATCH_WITHOUT_RESET' && f.symbol === 'M10'));
  assert.ok(audit.findings.some(f => f.rule === 'FLOATING_OR_UNREFERENCED_IO' && f.symbol === 'X2'));
  assert.equal(end.status, 'SESSION_CLOSED');
  assert.equal(trace.status, 'SEQUENCE_PASSED');
  assert.deepEqual(trace.results.map(r => r.scan_count), [49, 50, 51, 52, 53, 54]);

  console.log(project.project_path, check.compile_status);
  for (const finding of audit.findings) console.log(finding.severity, finding.symbol, finding.rule);
  console.log('\nScan   X0   T0   X2   M10');
  for (const { scan_count, observed } of trace.results) {
    const bits = ['X0', 'T0', 'X2', 'M10'].map(key => Number(observed[key]));
    console.log('  ' + scan_count + '    ' + bits.join('    '));
  }
  console.log('\nM10 stayed on through the X2 pulse and after release.');

  // Optionally save the same PDF that an MCP client can read as a resource.
  if (process.argv[2]) {
    const pdf = await request(3, 'resources/read', { uri: 'ispsoft://projects/sample_es2.isp/documentation.pdf' });
    assert.equal(pdf.contents[0].mimeType, 'application/pdf');
    writeFileSync(process.argv[2], Buffer.from(pdf.contents[0].blob, 'base64'), { flag: 'wx' });
    console.log('Saved', process.argv[2]);
  }
});
