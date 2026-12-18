import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { discussionFixture } from './thread-fixture.mjs';
import { connect, query } from '../src/queries.js';
import { discuss, recover } from '../src/discussion.js';
import { Journal } from '../src/journal.js';

const reply = { revisionId: 850, threadId: 36, action: 'reply', body: '模拟回复：核对重复发放。\n第二行。' };
async function setup(t) {
  const f = await discussionFixture();
  t.after(() => f.close());
  const open = async () => {
    const { client, ref } = await connect('id:85', { env: f.env });
    const p = await query(client, 'detail', ref);
    const journal = new Journal(client, f.env);
    const ui = { confirm: async () => true };
    const ctx = { mode: 'tui', hasUI: true, ui };
    const run = (input = reply, options = {}) => discuss(ctx, client, p, input, { env: f.env, show: async () => true, ...options });
    return { client, p, journal, run, ctx };
  };
  return { ...f, open, ...await open() };
}

test('requires local TUI, full preview and positive native confirmation; cancellation never sends', async t => {
  const { ctx, run, state, journal } = await setup(t);
  for (const mode of ['json', 'rpc', 'print']) {
    ctx.mode = mode;
    await assert.rejects(run(), /本地 Pi/);
  }
  ctx.mode = 'tui';
  ctx.ui.confirm = async () => { throw new Error('must not ask'); };
  assert.equal((await run(reply, { show: async () => false })).state, 'cancelled');
  for (const value of [false, undefined, 'true']) {
    ctx.ui.confirm = async () => value;
    assert.equal((await run({ ...reply, confirmed: true })).state, 'cancelled');
  }
  const controller = new AbortController();
  ctx.ui.confirm = async () => { controller.abort(); return true; };
  await assert.rejects(run(reply, { signal: controller.signal }), /终端/);
  assert.deepEqual(journal.list(true), []);
  assert.equal(state.writes, 0);
});

test('one reply, separate resolve and reopen, no hidden state change or redundant POST', async t => {
  const { state, run, open, journal, dir, session } = await setup(t);
  const result = await run(reply, { show: async lines => {
    const text = lines.join('\n');
    assert.ok(text.includes(reply.body));
    assert.match(text, /lin[\s\S]*id:85[\s\S]*R3[\s\S]*T36/);
    return true;
  } });
  assert.equal(result.state, 'done');
  assert.equal(state.thread.is_resolved, false);
  const next = await open();
  await assert.rejects(next.run(), /已有本人/);
  const resolve = { action: 'resolve', threadId: 36, revisionId: 850 };
  await assert.rejects(next.run({ ...resolve, body: 'extra' }), /附带回复/);
  await next.run(resolve, { show: async lines => lines.join('\n').includes('自动入队') });
  assert.equal(state.thread.is_resolved, true);
  const last = await open();
  await assert.rejects(last.run(resolve), /已经/);
  await last.run({ ...resolve, action: 'unresolve' });
  assert.equal(state.thread.is_resolved, false);
  assert.equal(state.writes, 3);
  assert.deepEqual(journal.list(), []);
  assert.equal(journal.list(true).length, 3);
  const disk = await readFile(join(dir, 'operations.sqlite'));
  const sessionData = JSON.parse(await readFile(session, 'utf8'));
  for (const forbidden of [sessionData.token, reply.body, '超时重试时会重复提交吗', 'Reward.cs', 'private-pending']) {
    assert.equal(disk.includes(forbidden), false);
  }
});

for (const failure of ['permission', 'version', 'thread', 'comment', 'session']) {
  test(`changed ${failure} after native confirmation: record is not sent`, async t => {
    const { state, session, ctx, run, journal } = await setup(t);
    ctx.ui.confirm = async () => {
      if (failure === 'permission') state.allow = false;
      if (failure === 'version') state.newHead = true;
      if (failure === 'thread') state.thread.version++;
      if (failure === 'comment') state.thread.comments[0].version++;
      if (failure === 'session') await writeFile(session, '{}');
      return true;
    };
    await assert.rejects(run());
    assert.equal(state.writes, 0);
    assert.equal(journal.list()[0].state, 'not_sent');
  });
}

test('operation storage failure, disabled gate, control characters or wrong revision fail closed', async t => {
  const { state, run, env, session } = await setup(t);
  await assert.rejects(run(reply, { env: { PI_P4PR_STATE_DIR: session } }), /记录/);
  await assert.rejects(run({ ...reply, body: 'ok\x1b[0m' }), /普通回复/);
  await assert.rejects(run({ ...reply, revisionId: 849 }), /换版/);
  env.PI_P4PR_THREAD_WRITES = '0';
  await assert.rejects(run(), /开关/);
  assert.equal(state.writes, 0);
});

test('reply committed but response lost: identify the exact single addition, no retry', async t => {
  const { state, run, journal, open, env } = await setup(t);
  state.drop = true;
  assert.equal((await run()).state, 'done');
  assert.equal(journal.list(true)[0].receipt, 102);
  const reopened = await open();
  assert.deepEqual(await recover(reopened.client, env), []);
  assert.equal(state.writes, 1);
});

test('lost evidence stays unknown across restarts, acknowledgement does not permit replay', async t => {
  const { state, run, journal, open, env, client } = await setup(t);
  state.drop = state.duplicate = true;
  await assert.rejects(run(), /结果未知/);
  journal.acknowledge(journal.list()[0].id);
  const a = await open(), b = await open();
  const [x, y] = await Promise.all([recover(a.client, env), recover(b.client, env)]);
  assert.equal(x[0].state, 'unknown');
  assert.equal(y[0].acknowledged, 1);
  await assert.rejects(a.run(), /结果未知/);
  assert.equal(new Journal({ user: 'other', origin: client.origin }, env).list().length, 0);
  assert.equal(state.writes, 1);
});

test('concurrent approval from two Pi instances yields one server mutation', async t => {
  const { state, run, ctx, open } = await setup(t);
  const b = await open();
  let count = 0, allow;
  const ready = new Promise(resolve => { allow = resolve; });
  ctx.ui.confirm = b.ctx.ui.confirm = async () => { if (++count === 2) allow(true); return ready; };
  const results = await Promise.allSettled([run(), b.run()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(state.writes, 1);
});

test('receipt retained while invisible; read-only recovery completes once visibility returns', async t => {
  const { state, run, journal, client, env } = await setup(t);
  state.hideAfter = true;
  await assert.rejects(run(), /结果未知/);
  assert.equal(journal.list()[0].receipt, 102);
  assert.equal((await recover(client, env))[0].state, 'unknown');
  state.invisible = false;
  assert.equal((await recover(client, env))[0].state, 'done');
  assert.equal(journal.list().length, 0);
  assert.equal(state.writes, 1);
});

test('an empty read after a failure is not proof of non-execution, only completed rows expire', async t => {
  const { state, run, open, env, journal, dir } = await setup(t);
  await run();
  const second = await open();
  state.reject = true;
  await assert.rejects(second.run({ ...reply, body: 'another' }), /结果未知/);
  const db = new DatabaseSync(join(dir, 'operations.sqlite'));
  db.exec('UPDATE operations SET updated=0');
  db.close();
  const pending = journal.list()[0];
  journal.prepare(pending);
  assert.deepEqual(journal.list(true).map(row => row.state).sort(), ['not_sent', 'unknown']);
  assert.equal((await recover(second.client, env)).find(row => row.state === 'unknown').id, pending.id);
  assert.equal(state.writes, 2);
});
