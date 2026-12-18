import test from 'node:test';
import assert from 'node:assert/strict';
import { discussionFixture } from './thread-fixture.mjs';
import { connect, query } from '../src/queries.js';
import { review, Notebook } from '../src/review.js';
import { decide, recover, discuss } from '../src/discussion.js';
import { Journal } from '../src/journal.js';

const approve = { action: 'approved', revisionId: 850, body: '' };
const changes = { action: 'changes_requested', revisionId: 850, body: '重连后重复发放，请先检查领取状态。' };
async function setup(t) {
  const f = await discussionFixture();
  t.after(() => f.close());
  const { client, ref } = await connect('id:85', { env: f.env });
  const p = await query(client, 'detail', ref);
  const book = new Notebook();
  const file = await review(client, p, { fileId: 8500, revisionId: 850 });
  const ctx = { mode: 'tui', hasUI: true, ui: { confirm: async () => true } };
  const options = { env: f.env, book, show: async () => true };
  const run = (input = approve) => decide(ctx, client, p, input, options);
  const mark = () => book.mark(client, file);
  return { ...f, run, client, file, p, book, ctx, options, mark };
}

test('approval: independent quick approval is bound to group, veto, revision and complete manual coverage', async t => {
  const { run, mark, state, options, book, client, file } = await setup(t);
  book.save(client, file, 'RIGHT', 21, 'local note').selected = true;
  mark(); mark();
  await assert.rejects(run(), /不能批准/);
  state.singleFile = true;
  options.show = async lines => {
    const preview = lines.join('\n');
    assert.match(preview, /Inventory[\s\S]*否决 ID：15[\s\S]*自动入队/);
    assert.doesNotMatch(preview, /local note/);
    return true;
  };
  assert.match((await run()).message, /不代表当前可合入/);
  assert.deepEqual(state.payload, { state: 'approved', revision_id: 850, body_markdown: '', quick_approval: { groups: ['Inventory'], veto_ids: [15] } });
  assert.ok(book.describe(client, file).notes[0].selected);
  await assert.rejects(run(), /相同表态/);
  assert.equal(state.writes, 1);
});

test('require changes needs specific evidence; no pending or quick approval included', async t => {
  const { run, mark, state } = await setup(t);
  await assert.rejects(run(changes), /先核实/);
  mark();
  await assert.rejects(run({ ...changes, body: '' }), /依据/);
  assert.equal((await run(changes)).state, 'done');
  assert.deepEqual(state.payload, { state: 'changes_requested', revision_id: 850, body_markdown: changes.body });
  assert.equal(state.writes, 1);
});

test('no self approval, RPC, stale target, missing group, switched-off gate or discussion bypass', async t => {
  const { run, p, client, ctx, options, state, mark, env } = await setup(t);
  state.singleFile = true;
  mark(); mark();
  await assert.rejects(decide(ctx, client, { ...p, author: client.user }, approve, options), /本人 PR/);
  await assert.rejects(discuss(ctx, client, p, { ...approve, threadId: 36 }, options), /单一操作/);
  await assert.rejects(run({ ...approve, revisionId: 849 }), /版本/);
  ctx.mode = 'rpc';
  await assert.rejects(run(), /终端/);
  ctx.mode = 'tui'; state.group = '';
  await assert.rejects(run(), /无条件批准/);
  env.PI_P4PR_VERDICT_WRITES = '0';
  await assert.rejects(run(), /开关/);
  assert.equal(state.writes, 0);
});

for (const drift of ['version', 'group', 'pending', 'coverage', 'cancel']) {
  test(`approval blocked after ${drift} at confirmation`, async t => {
    const { mark, run, ctx, state } = await setup(t);
    state.singleFile = true;
    mark(); mark();
    ctx.ui.confirm = async () => {
      if (drift === 'version') state.newHead = true;
      if (drift === 'group') state.group = 'Other';
      if (drift === 'coverage') mark();
      if (drift === 'pending') state.reviews.push({ id: 51, pr_id: 85, revision_id: 850, reviewer_user: 'lin', body_markdown: 'existing', state: 'pending', is_published: false });
      return drift !== 'cancel';
    };
    if (drift === 'cancel') assert.equal((await run()).state, 'cancelled');
    else await assert.rejects(run());
    assert.equal(state.writes, 0);
  });
}

test('lost verdict response with ambiguous records remains unknown; no new submission or migration', async t => {
  const { mark, state, run, client, env } = await setup(t);
  mark();
  state.drop = state.duplicate = true;
  await assert.rejects(run(changes), /结果未知/);
  const restart = await connect('id:85', { env });
  assert.equal((await recover(restart.client, env))[0].state, 'unknown');
  await assert.rejects(run(changes), /结果未知/);
  assert.equal(new Journal(client, env).list().length, 1);
  assert.equal(state.writes, 1);
});

test('unambiguous response loss is reconciled by matching public review, no retry', async t => {
  const { mark, state, run } = await setup(t);
  mark(); state.drop = true;
  assert.equal((await run(changes)).state, 'done');
  assert.equal(state.writes, 1);
});
