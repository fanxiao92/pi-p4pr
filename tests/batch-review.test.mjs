import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, query } from '../src/queries.js';
import { Notebook, review } from '../src/review.js';
import { publishBatch } from '../src/batch-review.js';
import { Ledger, fingerprint } from '../src/operations.js';
import { fixture } from './fixture.mjs';

async function setup(t) {
  const f = await fixture(({ url, data }) => {
    if (url.pathname.endsWith('/8500/diff')) data.hunks[0].lines.push({ kind: 'add', new_line: 22, content: 'new' });
  });
  t.after(() => f.close());
  const env = { PI_P4PR_SESSION_FILES: f.session, PI_P4PR_STATE_DIR: f.dir };
  const { client, ref } = await connect('id:85', { env });
  const p = await query(client, 'detail', ref), book = new Notebook();
  const diff = await review(client,p,{ revisionId: 850, fileId: 8500 });
  for (const [side,line] of [['LEFT',19],['RIGHT',21],['RIGHT',22]]) book.save(client,diff,side,line,`note-${line}`).selected = true;
  const state = { version: 1, complete: true, items: [], reviewId: 44, revisionId: 850, state: 'pending', bodyHash: fingerprint(''), sends: [] };
  const adapter = { conditional: true, verify: async () => {}, attest: () => ({ complete: state.complete, count: 0, version: state.version }),
    read: async () => {
      if (state.offline && state.items.length === 3) throw Error('offline');
      return structuredClone(state);
    },
    async append(_, version, note) {
      assert.equal(state.version, version);
      state.items.push({ ...note, id: ++state.version });
      if (state.other) state.items.unshift({ ...note, id: 89 });
      if (state.lose && state.items.length === 3) throw Error('lost');
    },
    async submit(_, id, version, action) {
      assert.equal(id,44); assert.equal(version,state.version); state.sends.push(action); state.state = action;
      if (state.drop) throw Error('response lost');
    },
  };
  const ctx = { mode: 'tui', hasUI: true, ui: { confirm: () => true } };
  const go = (show = () => true) => publishBatch(ctx,client,p,book,{ env, show, signal: new AbortController().signal });
  return { client, adapter, ctx, go, state, ledger: new Ledger(client,env), notes: () => book.describe(client,diff).notes };
}

test('batch: normal REST has no capability and never asks for permission; hidden set and cancel retain selections', async t => {
  const a = await setup(t);
  a.ctx.ui.confirm = () => assert.fail('preview only');
  assert.equal((await a.go((_, readOnly) => assert.ok(readOnly))).state,'preview');
  a.client.reviewBatch = a.adapter; a.state.complete = false;
  await assert.rejects(a.go(), /完整/);
  a.state.complete = true; assert.equal((await a.go(() => false)).state,'cancelled');
  assert.equal(a.state.items.length,0); assert.ok(a.notes().every(n => n.selected));
});

test('batch: third append timed out after applying; recover IDs and anchors, no submit/replay', async t => {
  const a = await setup(t); a.client.reviewBatch = a.adapter; a.state.lose = true;
  assert.equal((await a.go()).state,'partial');
  assert.equal(a.ledger.list()[0].added.length,3); assert.doesNotMatch(JSON.stringify(a.ledger.list()), /note-|Reward.cs/);
  await assert.rejects(a.go(), /未知/); assert.equal(a.state.items.length,3); assert.deepEqual(a.state.sends,[]);
});

test('batch: restart recovers third staged item only when every earlier ID, body and anchor matches', async t => {
  const a = await setup(t); a.client.reviewBatch = a.adapter; a.state.lose = a.state.offline = true;
  assert.equal((await a.go()).state,'unknown');
  const record = a.ledger.list()[0]; assert.equal(record.added.length,2);
  const { batchEvidence } = await import('../src/batch-review.js');
  a.state.offline = false; a.state.items[0].line++;
  assert.equal(await batchEvidence(a.client,record), undefined);
  a.state.items[0].line--;
  const result = await batchEvidence(a.client,record);
  assert.equal(result.stage,'staged'); assert.equal(result.added.length,3);
  assert.equal(result.state,'unknown'); assert.deepEqual(a.state.sends,[]);
});

test('batch: concurrent addition invalidates the set, no submit', async t => {
  const a = await setup(t); a.client.reviewBatch = a.adapter; a.state.other = true;
  assert.equal((await a.go()).state,'unknown'); assert.deepEqual(a.state.sends,[]);
});

test('batch: conditional pure comment publish response lost, full item-by-item readback once', async t => {
  const a = await setup(t); a.client.reviewBatch = a.adapter; a.state.drop = true;
  assert.equal((await a.go()).state,'done'); assert.deepEqual(a.state.sends,['commented']);
  assert.equal(a.ledger.list(true)[0].receipt,44); assert.ok(a.notes().every(x => !x.selected));
});
