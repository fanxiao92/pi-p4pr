import test from 'node:test';
import assert from 'node:assert/strict';
import { changeQueue, queueEvidence, queueStatus } from '../src/queue.js';
import { workflow } from './workflow-fixture.mjs';

const act = async (f, action = 'enqueue') => changeQueue(f.ctx, f.client, await f.target(), action, f.options);

test('queue: 202 acceptance, no duplicate automatic queue, cancel only QUEUED', async t => {
  const f = await workflow(t);
  assert.match((await act(f)).message, /不代表已合入/);
  assert.equal((await act(f)).state, 'existing');
  assert.match((await act(f, 'dequeue')).message, /已取消/);
  assert.deepEqual(f.state.writes.map(w => w.method), ['POST','DELETE']);
  assert.match((await queueStatus(f.client, await f.target())).message, /已取消/);
  f.state.add('FAILED');
  assert.match((await queueStatus(f.client, await f.target())).message, /失败/);
});

test('queue: disappearing accepted task stays unknown on restart, prevents replay', async t => {
  const f = await workflow(t);
  f.state.vanish = true;
  await assert.rejects(act(f), /未知/);
  await assert.rejects(queueEvidence(await f.open(), f.ledger.list()[0]));
  await assert.rejects(act(f), /未知/);
  assert.equal(f.state.writes.length, 1);
});

test('queue: lost response recovered by unique job, not a new POST', async t => {
  const f = await workflow(t); f.state.drop = true;
  assert.equal((await act(f)).receipt, 41);
  assert.equal(f.state.writes.length, 1);
});

test('queue: skip RPC, cancellation, stale job, revoked permission, active execution', async t => {
  const f = await workflow(t);
  f.ctx.mode = 'rpc'; await assert.rejects(act(f), /终端/); f.ctx.mode = 'tui';
  f.ctx.ui.confirm = () => false; assert.equal((await act(f)).state, 'cancelled');
  f.state.mergeable = false; await assert.rejects(act(f), /阻塞/); f.state.mergeable = true;
  const job = f.state.add(); job.revision_id--;
  await assert.rejects(act(f), /其他版本/); job.revision_id++;
  f.ctx.ui.confirm = () => { job.state = 'PREPARING'; return true; };
  await assert.rejects(act(f, 'dequeue'), /仅排队/);
  f.state.allow = false; await assert.rejects(act(f), /权限/);
  assert.equal(f.state.writes.length, 0);
});

test('queue: require PR + task + revision + digest + submitted CL; changed version or conflict never reports merged', async t => {
  const f = await workflow(t), { pr } = f.state;
  Object.assign(pr, { state: 'merged', merged_cl: 999, merged_revision_id: 810, merged_manifest_sha256: pr.head_manifest_sha256 });
  assert.equal((await f.target()).queue.verified, false);
  const job = f.state.add('MERGED'); job.submitted_cl = 999;
  assert.equal((await f.target()).queue.verified, true);
  for (const patch of [{ submitted_cl: 998 }, { revision_id: 809 }, { manifest_sha256: 'a'.repeat(64) }]) {
    const before = { ...job }; Object.assign(job, patch);
    assert.equal((await f.target()).queue.verified, false); Object.assign(job, before);
  }
  assert.equal(f.state.writes.length, 0);
});
