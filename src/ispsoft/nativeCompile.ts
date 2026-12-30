import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeContainer, inspectContainer, ldNetworks, propertyValue, sections } from './containers.js';
import { computeContentHash, decodeCodepage, MAX_FILE_BYTES, sha256 } from './limits.js';
import { parseNetworks, netToIl } from './mpu2il.js';
import { hasFile, readFileBuffer } from './workspace.js';

const base = fileURLToPath(new URL('../../', import.meta.url));
const root = path.basename(base) === 'dist' ? path.dirname(base) : base;
const worker = path.join(root, 'native', 'ispsoft_worker.py');

interface WorkerResult {
  success: boolean;
  status: string;
  version?: string;
  action?: string;
  recovery_required?: boolean;
  sidecars_restored?: boolean;
  title_match?: boolean;
  private_desktop?: boolean;
  menu_verified?: boolean;
  diagnostics?: { errors: number; warnings: number; compile_pane_detected: boolean };
  capture_sha256?: string;
  outputs?: Record<string, string>;
}

function runWorker(...args: string[]): WorkerResult {
  const python = process.env.ISPSOFT_PYTHON || 'python';
  if (python !== 'python' && !path.isAbsolute(python)) return { success: false, status: 'INVALID_PYTHON_PATH' };
  // The worker bounds its own waits. Killing it mid-compile could skip restoration.
  const proc = spawnSync(python, ['-I', worker, ...args], {
    windowsHide: true, cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024,
    timeout: args[0] === 'probe' ? 20000 : undefined,
  });
  if (proc.status === 0) {
    try {
      const result = JSON.parse(proc.stdout);
      if (typeof result?.success === 'boolean' && typeof result.status === 'string') return result;
    } catch { /* Missing or corrupt worker evidence. */ }
  }
  return { success: false, status: proc.error ? 'PYTHON_UNAVAILABLE' : 'WORKER_FAILED', recovery_required: args[0] !== 'probe' };
}

export function nativeCapability() {
  const scope = { model: 'ES2', language: 'LD', version: '3.24' };
  if (process.platform !== 'win32') return { ...scope, status: 'WINDOWS_REQUIRED' };
  if (process.env.ISPSOFT_NATIVE_ENABLED !== 'true') return { ...scope, status: 'DISABLED' };
  if (!fs.existsSync(worker)) return { ...scope, status: 'WORKER_MISSING' };
  const result = runWorker('probe');
  const available = result.success && result.status === 'AVAILABLE' && result.version === scope.version;
  return { ...scope, status: available ? 'AVAILABLE' : result.success ? 'PROBE_FAILED' : result.status };
}

// ISPSoft rewrites project paths, comments, line endings and NET_MODIFY on
// compile. Compare execution flags, links and IL decoded from the nodes instead.
export function ladderSnapshot(bytes: Buffer) {
  const c = decodeContainer(bytes);
  if (c.layout !== 'ispsoft-3.24-v8' || inspectContainer(c).project_model !== 'ES2') {
    throw new Error('NATIVE_ES2_REQUIRED');
  }
  const source = decodeCodepage(c.source, c.encoding);
  const programs = sections(source, 'POU').map(({ inner }) => {
    const name = propertyValue(inner, 'P_Name');
    if (!name || propertyValue(inner, 'P_Lang') !== '1' || propertyValue(inner, 'P_type') !== '0') {
      throw new Error('NATIVE_LD_PROGRAM_REQUIRED');
    }
    const networks = ldNetworks(inner).map(body => {
      const [net] = parseNetworks('<NETWORK_START>' + body + '<NETWORK_END>');
      const links = body.split('<PROPERTIES_END>')[1]?.replace(/\r/g, '').trim();
      if (!links || !net || net.id < 0 || net.metaIl || !net.root.length || !net.out.length ||
          net.root.some(n => ![1, 2, 3, 4, 6].includes(n.type)) ||
          net.out.some(n => ![13, 15, 16, 29].includes(n.type))) {
        throw new Error('UNSUPPORTED_NATIVE_LADDER');
      }
      const il = netToIl(net).map(([op, operands]) => [op, ...operands].join(' '));
      if (!il.length) throw new Error('EMPTY_NATIVE_LADDER');
      return { id: net.id, label: net.label, active: propertyValue(body, 'NET_ACTIVE'), links, il };
    });
    return { name, active: propertyValue(inner, 'P_Active'), networks };
  });
  if (!programs.some(p => p.active === 'TRUE' && p.networks.some(n => n.active === 'TRUE'))) {
    throw new Error('NO_ACTIVE_NATIVE_LADDER');
  }
  return programs;
}

export function verifyVendorReadback(expected: Buffer, shadow: Buffer, positions: string) {
  const source = ladderSnapshot(expected);
  const actual = ladderSnapshot(shadow);
  if (JSON.stringify(source) !== JSON.stringify(actual)) throw new Error('NATIVE_LADDER_MISMATCH');
  const lines = positions.trim().split(/\r?\n/);
  for (const pou of actual) {
    if (pou.active !== 'TRUE') continue;
    const count = pou.networks.filter(n => n.active === 'TRUE').reduce((sum, n) => sum + n.il.length, 0);
    const entries = lines.filter(line => line.startsWith('[' + pou.name + ']'));
    if (entries.length !== count || entries.some(line => !/\]\(\d+\)\s+\{\d+\}$/.test(line))) {
      throw new Error('NATIVE_INSTRUCTION_COUNT_MISMATCH');
    }
  }
  return {
    verified: true, source: 'ISPSoft .~isp', shadow_hash: computeContentHash('isp', shadow),
    network_count: actual.reduce((sum, p) => sum + p.networks.length, 0),
    programs: actual.map(p => ({ name: p.name, networks: p.networks.map(({ id, active, il }) => ({ id, active, il })) })),
  };
}

function readOutput(filename: string) {
  const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size === 0 || stat.size > MAX_FILE_BYTES) throw new Error('NATIVE_OUTPUT_MISSING');
  return fs.readFileSync(filename);
}

export function compileNative(project: string, bytes: Buffer, action: 'check' | 'compile') {
  const baseResult = {
    action, vendor_compile: 'NOT_RUN', vendor_check: 'NOT_RUN', readback_verified: false,
    project_content_hash: computeContentHash('isp', bytes), device_contacted: false,
  };
  if (!/\.isp$/i.test(project) || bytes.includes(Buffer.from('ISPSOFT-MCP-TRAILER'))) {
    return { ...baseResult, success: false, status: 'NATIVE_PROJECT_REQUIRED' };
  }
  try { ladderSnapshot(bytes); } catch (e) {
    return { ...baseResult, success: false, status: (e as Error).message };
  }
  const capability = nativeCapability();
  if (capability.status !== 'AVAILABLE') return { ...baseResult, success: false, status: capability.status };
  const companion = project.replace(/\.isp$/i, '.ini');
  const ini = hasFile(companion) ? readFileBuffer(companion) : null;
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'ispsoft-native-'));
  const stem = path.join(dir, 'ES2__MCP_' + randomBytes(6).toString('hex'));
  let keepRecovery = false;
  let evidence: WorkerResult | undefined;
  const failed = { ...baseResult, success: false, ['vendor_' + action]: 'UNCONFIRMED' };
  try {
    fs.writeFileSync(stem + '.isp', bytes, { flag: 'wx' });
    if (ini) fs.writeFileSync(stem + '.ini', ini, { flag: 'wx' });
    keepRecovery = true;
    evidence = runWorker(action, stem + '.isp');
    keepRecovery = !!evidence.recovery_required || (!evidence.sidecars_restored && fs.existsSync(path.join(dir, 'prior')));
    if (keepRecovery) return { ...failed, status: evidence.status, evidence, recovery_directory: dir };
    if (!evidence.success) return { ...failed, status: evidence.status, evidence };
    const counts = evidence.diagnostics;
    if (evidence.action !== action || !evidence.private_desktop || !evidence.menu_verified || !evidence.title_match ||
        !evidence.sidecars_restored || !counts?.compile_pane_detected || counts.errors !== 0 ||
        !Number.isInteger(counts.warnings) || counts.warnings < 0 || !evidence.capture_sha256) {
      throw new Error('NATIVE_RESULT_UNCONFIRMED');
    }
    if (!readOutput(stem + '.isp').equals(bytes) || !readFileBuffer(project).equals(bytes) ||
        (ini ? !readFileBuffer(companion).equals(ini) : hasFile(companion))) {
      throw new Error('PROJECT_CHANGED_DURING_COMPILE');
    }
    if (action === 'check') {
      return { ...baseResult, success: true, status: 'NATIVE_CHECK_PASSED', vendor_check: 'PASSED', evidence };
    }
    const code = readOutput(path.join(dir, 'CompiledCode.txt'));
    const positions = readOutput(path.join(dir, 'CompiledProgPos.txt'));
    if (sha256(code) !== evidence.outputs?.['CompiledCode.txt'] || sha256(positions) !== evidence.outputs?.['CompiledProgPos.txt']) {
      throw new Error('NATIVE_OUTPUT_MISMATCH');
    }
    const readback = verifyVendorReadback(bytes, readOutput(stem + '.~isp'), positions.toString('latin1'));
    return { ...baseResult, success: true, status: 'NATIVE_COMPILE_READBACK_VERIFIED',
      vendor_compile: 'PASSED', readback_verified: true, readback, evidence };
  } catch (e) {
    return { ...failed, evidence, status: /^[A-Z_]+$/.test((e as Error).message) ? (e as Error).message : 'NATIVE_EVIDENCE_FAILED',
      ...(keepRecovery ? { recovery_directory: dir } : {}) };
  } finally {
    if (!keepRecovery) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
