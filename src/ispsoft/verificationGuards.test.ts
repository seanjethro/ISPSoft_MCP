import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractActiveProjectRefs } from './authoring.js';
import { buildEs2V8Container } from './containers.js';
import { parseIl } from './dvp.js';
import { buildPou, splitNets } from './il2mpu.js';
import { contactCondition } from './formalVerify.js';
import { ladderSnapshot, verifyVendorReadback } from './nativeCompile.js';
import {
  listAllFiles, readFileBuffer, resetWorkspaceMemoryCacheForTests, writeFileBuffer, writeProjectCandidateAndBackup,
} from './workspace.js';

const pou = buildPou(splitNets(parseIl('LD X0\nOR X1\nSET M10\nLD X2\nRST M10')));
const source = '<PROJECT>\r\nPrj_DT=ES2\r\n</PROJECT>\r\n' + pou;
const bytes = buildEs2V8Container(source);

test('Boolean ladder analysis distinguishes contradictions, alternatives and unproved conditions', () => {
  const check = (code: string) => contactCondition(parseIl(code + '\nRST M10'));
  assert.equal(check('LD X2\nANI x2'), 'impossible');
  assert.equal(check('LDI X2\nAND X2'), 'impossible');
  assert.equal(check('LD X2\nANI X2\nOR X3'), 'possible');
  assert.equal(check('LDI X2\nOR X2'), 'possible');
  assert.equal(check('LDP X2'), 'unknown');
  assert.equal(check('LD M0\n' + Array.from({ length: 10 }, (_, i) => 'AND M' + (i + 1)).join('\n')), 'unknown');
});

test('cross-references ignore disabled programs, tasks and networks', () => {
  const task = '<TASK>\nT_PName=Prog0\nT_Active=TRUE\n</TASK>\n';
  const refs = (text: string) => extractActiveProjectRefs(text).map(ref => ref.address);
  assert.ok(refs(task + source).includes('X0'));
  assert.deepEqual(refs(task + source.replace('P_Active=TRUE', 'P_Active=FALSE')), []);
  assert.deepEqual(refs(task.replace('TRUE', 'FALSE') + source), []);
  assert.deepEqual(refs(task.replace('Prog0', 'Other') + source), []);
  assert.ok(!refs(source.replace('NET_ACTIVE=TRUE', 'NET_ACTIVE=FALSE')).includes('X0'));
});

test('vendor comparison checks physical ladder links, active flags, IL and program positions', () => {
  const positions = [0, 1, 2, 3, 4].map(i => '[Prog0](0) {' + i + '}').join('\r\n');
  assert.match(source, /LNK_C=2\r*\nLNK_L=1/);
  assert.deepEqual(ladderSnapshot(bytes)[0].networks[0].il, ['LD X0', 'OR X1', 'SET M10']);
  const normalized = buildEs2V8Container(source.replaceAll('NET_MODIFY=TRUE', 'NET_MODIFY=FALSE'));
  assert.equal(verifyVendorReadback(bytes, normalized, positions).network_count, 2);
  for (const changed of [
    source.replace('LNK_C=2', 'LNK_C=1'),
    source.replace('NET_ACTIVE=TRUE', 'NET_ACTIVE=FALSE'),
    source.replace('DEV_NAME=X2', 'DEV_NAME=X3'),
  ]) {
    assert.throws(() => verifyVendorReadback(bytes, buildEs2V8Container(changed), positions), /LADDER_MISMATCH/);
  }
  assert.throws(() => verifyVendorReadback(bytes, normalized, '[Other](0) {0}'), /INSTRUCTION_COUNT/);
  assert.throws(() => ladderSnapshot(buildEs2V8Container(source.replace('NET_FOLD=FALSE', 'META_IL=LD,X0'))),
    /UNSUPPORTED_NATIVE_LADDER/);
});

test('external changes invalidate bytes and preconditions even with identical size and timestamp', () => {
  const previous = process.env.ISPSOFT_WORK_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ispsoft-occ-'));
  process.env.ISPSOFT_WORK_DIR = dir;
  resetWorkspaceMemoryCacheForTests();
  try {
    const input = '/workspace/input.isp';
    const disk = path.join(dir, 'input.isp');
    writeFileBuffer(input, Buffer.from('before'));
    const prior = readFileBuffer(input);
    const stat = fs.statSync(disk);
    fs.writeFileSync(disk, 'edited');
    fs.utimesSync(disk, stat.atime, stat.mtime);
    for (const inPlace of [true, false]) {
      assert.throws(() => writeProjectCandidateAndBackup(input, '/workspace/out.isp', prior, bytes, inPlace),
        /Source changed/);
      assert.deepEqual(fs.readdirSync(dir), ['input.isp']);
    }
    assert.equal(readFileBuffer(input).toString(), 'edited');
    fs.writeFileSync(path.join(dir, 'input.ini'), 'new companion');
    const saved = writeProjectCandidateAndBackup(input, '/workspace/out.isp', readFileBuffer(input), bytes);
    assert.equal(readFileBuffer(saved.backup).toString(), 'edited');
    assert.equal(readFileBuffer('/workspace/out.before.ini').toString(), 'new companion');
    fs.renameSync(disk, path.join(dir, 'external.isp'));
    assert.ok(listAllFiles().includes('/workspace/external.isp'));
    assert.ok(!listAllFiles().includes(input));
    assert.throws(() => readFileBuffer(input), /File not found/);
  } finally {
    resetWorkspaceMemoryCacheForTests();
    if (previous === undefined) delete process.env.ISPSOFT_WORK_DIR;
    else process.env.ISPSOFT_WORK_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
