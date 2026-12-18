import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { previewCL, authorQuery } from '../src/author.js';
import { workspace } from '../src/p4.js';
import { p4Fixture } from './p4-fixture.mjs';

const cl = 123;

test('author: identity from current directory, numbered pending list and repeated explicit selection', async t => {
  const f = await p4Fixture(t);
  f.clients.push({ ...f.clients[0], client: 'lin-alt' });
  await assert.rejects(f.open(), /多个 P4 Client/);
  await assert.rejects(f.open({ select: async () => undefined }), /取消/);
  const work = await f.open({ select: async (_, names) => names[0] });
  const { identity, items } = await authorQuery(work, { view: 'list' });
  assert.equal(identity.serverId, 'dev');
  assert.equal(identity.stream, f.stream);
  assert.deepEqual(items, [{ cl, description: f.description, shelved: true }]);
  await assert.rejects(previewCL(work, 'default'), /Default/);
  await assert.rejects(previewCL(work, '123; echo bad'), /编号/);
  await assert.rejects(previewCL(work, 999), /本人/);
  assert.ok(!f.calls.some(c => c.cmd === 'print'));
});

test('author: compare both, fixed CL scope, no newer disk edits in the original shelf', async t => {
  const f = await p4Fixture(t), work = await f.open();
  await assert.rejects(previewCL(work, cl), /明确选择/);
  await assert.rejects(previewCL(work, cl, { select: async () => undefined }), /取消/);
  const shelf = await previewCL(work, cl, { source: 'shelf' });
  assert.equal(shelf.state, 'different');
  assert.deepEqual(shelf.files[0].lines, ['-1 Grant();', '+1 GrantOnce();']);
  assert.match(shelf.scope, /未搁置.*不进入/);
  assert.deepEqual(shelf.differences[0].changes, ['内容变化']);
  assert.doesNotMatch(JSON.stringify(shelf), /GrantLater|tests passed|测试通过/);
  const local = await previewCL(work, cl, { source: 'local' });
  assert.deepEqual(local.files[0].lines, ['-1 Grant();', '+1 GrantLater();']);
  assert.match(local.draft.body, /未验证/);
  assert.notEqual(local.snapshotId, shelf.snapshotId);
  assert.ok(f.calls.some(c => c.cmd === 'print' && c.args.at(-1) === `${f.path}@=123`));
  assert.ok(f.calls.some(c => c.cmd === 'where' && c.args[0] === f.path && c.args.length === 1));
});

test('author: no shelf versus identical shelf, mixed line endings and hard content binding', async t => {
  const f = await p4Fixture(t), work = await f.open();
  await writeFile(f.file, 'GrantOnce();\r\n');
  const same = await previewCL(work, cl);
  assert.equal(same.state, 'same');
  assert.equal(same.source, 'shelf');
  f.stored = [];
  const initial = await previewCL(work, cl);
  assert.equal(initial.state, 'unshelved');
  assert.equal(initial.source, 'local');
  await assert.rejects(previewCL(work, cl, { source: 'shelf' }), /没有可用内容/);
  const drafts = new Map();
  const suggestion = { view: 'propose', cl, source: 'local', snapshotId: initial.snapshotId, title: '修正重连奖励', body: '只发放一次。\n未验证。' };
  await authorQuery(work, suggestion, drafts);
  assert.equal(drafts.get(initial.snapshotId).title, suggestion.title);
  await assert.rejects(authorQuery(work, suggestion, drafts), /覆盖/);
  await writeFile(f.file, 'Changed();\n');
  await assert.rejects(authorQuery(work, suggestion, drafts), /已变化/);
  assert.equal(drafts.size, 1);
});

test('author: separately identify missing, added, changed and deleted files', async t => {
  const f = await p4Fixture(t);
  const add = `${f.stream}/Game/New.cs`, del = `${f.stream}/Game/Old.cs`;
  f.opened.push({ path: add, type: 'text', action: 'add' });
  f.stored.push({ path: del, type: 'text', action: 'delete', rev: '17' });
  f.base.set(`${del}#17`, 'Removed();\n');
  await writeFile(join(f.dir, 'New.cs'), 'Added();\n');
  const work = await f.open();
  const p = await previewCL(work, cl, { source: 'shelf' });
  assert.equal(p.differences.length, 3);
  assert.deepEqual(p.files.find(a => a.path === del).lines, ['-1 Removed();']);
  assert.ok(!p.files.some(a => a.path === add));
  assert.match(p.draft.body, /删除 1/);
  const q = await previewCL(work, cl, { source: 'local' });
  assert.deepEqual(q.files.find(a => a.path === add).lines, ['+1 Added();']);
  assert.ok(!q.files.some(a => a.path === del));
  assert.ok(!f.calls.some(c => c.args.at(-1) === `${add}#0`));
});

test('author: ownership, roots, inconsistent mapping or server cannot be bypassed by direct CL', async t => {
  const f = await p4Fixture(t);
  f.mutate = (cmd, rows) => { if (cmd === 'client') rows[0].Owner = 'other'; };
  await assert.rejects(f.open(), /身份/);
  f.mutate = (cmd, rows) => { if (cmd === 'clients') rows[0].Root = join(f.dir, 'inner'); };
  await assert.rejects(f.open(), /没有匹配/);
  f.clients[0].Root = f.root;
  f.mutate = undefined;
  const work = await f.open();
  f.mutate = (cmd, rows) => { if (cmd === 'describe') rows[0].client = 'wrong'; };
  await assert.rejects(previewCL(work, cl), /工作区/);
  f.mutate = (cmd, rows, args) => { if (cmd === 'where' && args[0] === f.path) rows[0].path = join(f.root, '..', 'outside'); };
  await assert.rejects(previewCL(work, cl), /超出工作区/);
  f.mutate = (cmd, rows) => { if (cmd === 'info') rows[0].ServerID = 'foreign'; };
  await assert.rejects(previewCL(work, cl), /身份/);
});

test('author: normalized print digest mismatch, missing base, unsupported action, secret and pattern paths stop', async t => {
  const f = await p4Fixture(t), work = await f.open();
  f.mutate = (cmd, rows, args) => { if (cmd === 'print' && args.at(-1).endsWith('@=123')) return Buffer.from('other'); };
  await assert.rejects(previewCL(work, cl, { source: 'shelf' }), /摘要/);
  f.mutate = undefined;
  f.opened[0].rev = 'none';
  await assert.rejects(previewCL(work, cl), /基线/);
  f.opened[0].action = 'move/add';
  await assert.rejects(previewCL(work, cl), /支持/);
  for (const bad of ['.env', '.../Else.cs', '../outside', 'Other#head', 'x@123', 'session.json']) {
    f.opened[0].path = `${f.stream}/${bad}`;
    await assert.rejects(previewCL(work, cl), /路径|凭据/);
  }
});

test('author: disk and shelf mutations during preview abort instead of returning mixed evidence', async t => {
  const f = await p4Fixture(t), work = await f.open();
  f.mutate = async (cmd, rows, args) => {
    if (cmd === 'print' && args.at(-1).endsWith('#5')) await writeFile(f.file, 'Late();\n');
  };
  await assert.rejects(previewCL(work, cl, { source: 'local' }), /变化/);
  f.mutate = (cmd, rows, args) => {
    if (cmd === 'print' && args.at(-1).endsWith('#5')) f.stored[0].body = 'Replacement();';
  };
  await assert.rejects(previewCL(work, cl, { source: 'shelf' }), /变化/);
});

test('author: equal bytes do not hide baseline drift, binary coverage or a changed long CL description', async t => {
  const f = await p4Fixture(t);
  f.opened[0].type = f.stored[0].type = 'binary';
  f.stored[0].body = Buffer.from([0, 255, 1]);
  f.stored[0].rev = '6';
  f.description = 'x'.repeat(1300) + ' first';
  await writeFile(f.file, f.stored[0].body);
  const work = await f.open();
  const p = await previewCL(work, cl, { source: 'shelf' });
  assert.deepEqual(p.differences[0].changes, ['基线变化']);
  assert.equal(p.files[0].lines, undefined);
  assert.match(p.files[0].reason, /二进制/);
  assert.ok(f.calls.every(c => c.cmd !== 'print' || !c.args.at(-1).includes('#')));
  f.description = 'x'.repeat(1300) + ' second';
  const next = await previewCL(work, cl, { source: 'shelf' });
  assert.equal(p.description, next.description);
  assert.notEqual(p.snapshotId, next.snapshotId);
});

test('author: hide sensitive text and terminal escapes, mark incomplete evidence', async t => {
  const f = await p4Fixture(t);
  f.stored = [];
  await writeFile(f.file, 'Grant();\npassword = "not-for-display"\n\x1b[33mextra\x1b[0m\n');
  const p = await previewCL(await f.open(), cl);
  assert.doesNotMatch(JSON.stringify(p), /not-for-display|\\u001b/);
  assert.match(p.files[0].reason, /脱敏/);
  assert.match(p.draft.body, /没有完整/);
});

test('author: executable missing from isolated PATH does not probe the working directory', async t => {
  const f = await p4Fixture(t);
  const path = process.env.PATH, disabled = process.env.PI_P4PR_DISABLE_P4;
  try {
    process.env.PATH = f.root;
    delete process.env.PI_P4PR_DISABLE_P4;
    await assert.rejects(workspace(f.dir), /未找到 P4 CLI/);
  } finally {
    process.env.PATH = path;
    if (disabled !== undefined) process.env.PI_P4PR_DISABLE_P4 = disabled;
  }
});

test('author: protected local mappings, unresolved files and ambiguous P4 records stop before a diff', async t => {
  const f = await p4Fixture(t), work = await f.open();
  await writeFile(join(f.dir, '.env'), 'do not display');
  f.mutate = (cmd, rows, args) => {
    if (cmd === 'where' && args[0] === f.path) rows[0].path = join(f.dir, '.env');
  };
  await assert.rejects(previewCL(work, cl, { source: 'local' }), /凭据|映射/);
  f.mutate = (cmd, rows) => { if (cmd === 'fstat') rows[0].unresolved = 'unknown'; };
  await assert.rejects(previewCL(work, cl, { source: 'local' }), /冲突/);
  f.mutate = (cmd, rows) => { if (cmd === 'changes') rows.push({ data: 'unrecognized' }); };
  await assert.rejects(work.list(), /清单/);
  assert.equal(f.calls.some(c => c.cmd === 'print'), false);
});

test('author: malformed P4 replies, disabled executable and aborted request do not fall back', async t => {
  const f = await p4Fixture(t);
  f.mutate = () => Buffer.from('{invalid');
  await assert.rejects(f.open(), /解析/);
  f.mutate = () => [{ severity: 3, data: 'private diagnostics' }];
  await assert.rejects(f.open(), e => /错误/.test(e.message) && !/diagnostics/.test(e.message));
  await assert.rejects(f.open({ signal: AbortSignal.abort() }), /取消/);
  const previous = process.env.PI_P4PR_DISABLE_P4;
  process.env.PI_P4PR_DISABLE_P4 = '1';
  try { await assert.rejects(workspace(f.dir), /禁用/); }
  finally {
    if (previous === undefined) delete process.env.PI_P4PR_DISABLE_P4;
    else process.env.PI_P4PR_DISABLE_P4 = previous;
  }
});
