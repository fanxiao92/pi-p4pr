import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Watch, modelAdvice } from '../src/watch.js';
import { watchPanel } from '../src/watch-panel.js';
import { periods, sharedInbox } from '../src/watch-store.js';
import { Problem } from '../src/api.js';
import { connect } from '../src/queries.js';
import { fixture } from './fixture.mjs';

async function setup(t) {
  const http = await fixture(); t.after(() => http.close());
  const env = { PI_P4PR_STATE_DIR: http.dir };
  const data = { clock: 1000, inbox: [], busy: false, advice: [], messages: [], calls: [],
    pr: { id: 81, rev: 1, revisionId: 810, jobs: [], state: 'open', decisions: [], checks: [], blockers: [], discussions: [], warnings: [] } };
  const client = { user: 'lin', origin: http.origin, identity: `${http.origin} · lin`, sessionKey: 'mock',
    async verify() { if (data.authError) throw data.authError; if (data.changed) this.sessionKey = 'different'; return this; },
    mine: async () => { data.calls.push('mine'); return { items: [data.pr], warnings: [] }; },
    inbox: async () => { data.calls.push('inbox'); if (data.failure) throw data.failure; return { items: data.inbox }; },
    detail: async ref => { data.calls.push(ref.id); if (data.error) throw data.error; await data.hold; return { ...structuredClone(data.pr), id: ref.id }; },
  };
  const ctx = { isIdle: () => !data.busy, ui: { notify: s => data.messages.push(s), setStatus() {} } };
  const open = () => {
    const w = new Watch(client, ctx, { env, now: () => data.clock, connect: async () => client,
      advice: async (_, p, events) => { data.advice.push([p.id,events]); return '仅供参考'; } });
    t.after(() => w.close()); return w;
  };
  const a = open(), b = open();
  const refresh = async (owner = a) => { owner.store.set('refresh'); await owner.tick(); };
  const fail = () => { data.pr.checks = [{ name: 'ci', attempt: 1, status: 'completed', conclusion: 'failure', evidence: 'private-text' }]; };
  return { data, a, b, refresh, client, fail, http, ctx, open };
}

test('watch: one lease, crash takeover, no baseline replay, no model by default, status periods', async t => {
  const { a,b,data,fail,refresh } = await setup(t);
  await Promise.all([a.tick(), b.tick()]);
  assert.deepEqual(data.calls, ['mine','inbox',81]);
  assert.equal(data.messages.length, 0); assert.equal(a.store.read().due[81], data.clock + periods.waiting * 1000);
  fail(); data.clock += 46000; await refresh(b); await a.tick();
  assert.equal(data.messages.length, 1); assert.deepEqual(data.advice, []);
  await refresh(b); assert.equal(data.messages.length, 1);
  data.pr.state = 'draft'; data.pr.checks = []; await refresh(b);
  assert.equal(b.store.read().due[81], data.clock + 600000);
  data.pr.checks = [{ status: 'running' }]; await refresh(b);
  assert.equal(b.store.read().due[81], data.clock + 60000);
  data.pr.jobs = [{ state: 'QUEUED' }]; await refresh(b);
  assert.equal(b.store.read().due[81], data.clock + 30000);
});

test('smart: coalesce while busy, ignore expired facts, analyze new same-revision replies once, stop and resume', async t => {
  const { a,b,data,fail,refresh,http } = await setup(t);
  await a.tick(); a.store.set('smart', 81, true);
  data.busy = true; fail(); await refresh(); data.pr.checks = []; await refresh();
  data.busy = false; await a.tick(); assert.deepEqual(data.advice, []);
  data.busy = true; fail(); data.pr.discussions = [{ id: 5, lastId: 9, last: 'private-reply' }]; await refresh();
  assert.deepEqual(data.messages, []);
  data.busy = false; await a.tick(); assert.equal(data.messages.length, 1); assert.equal(data.advice.length, 1);
  a.close(); await refresh(b); assert.equal(data.advice.length, 1);
  data.pr.discussions[0].lastId++; await refresh(b); assert.equal(data.advice.length, 2);
  b.store.set('smart',81,false); data.pr.discussions[0].lastId++; await refresh(b); assert.equal(data.advice.length, 2);
  b.store.set('stop',81); data.calls = []; await refresh(b); assert.ok(!data.calls.includes(81));
  b.store.set('on',81); await refresh(b); assert.ok(data.calls.includes(81));
  assert.doesNotMatch((await readFile(join(http.dir,'operations.sqlite'))).toString(), /private-text|private-reply/);
});

test('watch: 429 survives refresh, takeover and restart, unauthorized stops, 403 keeps prior snapshot', async t => {
  const { a,b,data,refresh } = await setup(t); await a.tick();
  const first = a.store.read().items[81].checkedAt;
  data.error = new Problem('forbidden',403); data.clock++; await refresh();
  assert.equal(a.store.read().items[81].checkedAt, first); assert.equal(a.store.read().items[81].error, '访问受限');
  data.error = undefined; data.failure = new Problem('limited',429,420); await refresh();
  a.close(); data.calls = []; data.clock += 400000; await refresh(b); assert.deepEqual(data.calls, []);
  data.clock += 21000; data.failure = new Problem('unauthorized',401); await refresh(b);
  assert.equal(b.store.read().unauthorized,true); data.calls=[]; data.clock += 999000; await refresh(b); assert.deepEqual(data.calls, []);
});

test('watch: late response discarded on shutdown, stopped target stays stopped and mute does not stop polling', async t => {
  const { a,b,data,refresh,fail } = await setup(t); await a.tick(); fail(); a.store.set('mute', undefined, true);
  await refresh(); assert.ok(a.store.read().items[81].last.facts['失败']); assert.equal(data.messages.length, 0);
  let release; data.hold = new Promise(r => { release = r; });
  data.pr.rev = 2; const run = refresh(); await new Promise(r => setImmediate(r)); a.close(); release(); await run;
  assert.equal(b.store.read().items[81].last.rev, 1);
  b.store.set('pause'); data.calls = []; await refresh(b); assert.deepEqual(data.calls, []);
  b.store.set('on'); b.store.set('mute',undefined,false); await b.tick(); assert.equal(b.store.read().items[81].last.rev, 2);
});

test('watch: only current rereview survives busy handover; removing inbox item cancels the reminder', async t => {
  const { a,b,data,refresh } = await setup(t);
  await a.tick(); data.busy = true;
  data.inbox = [{ id: 85, revisionId: 851, why: 'new' }]; await refresh();
  data.inbox[0].rereview = true; data.inbox[0].revisionId++; await refresh();
  a.close(); data.busy = false; await b.tick(); await refresh(b);
  assert.equal(data.messages.length,1); assert.match(data.messages[0], /id:85.*待复审/);
  assert.doesNotMatch(data.messages[0],/新待审/);
  data.busy = true; data.inbox[0].revisionId++; await refresh(b); data.inbox=[]; await refresh(b);
  data.busy = false; await b.tick(); assert.equal(data.messages.length,1); assert.deepEqual(data.advice,[]);
});

test('watch: deferred merge must be verified again after takeover, then stops polling', async t => {
  const { a,b,data,client,refresh } = await setup(t);
  await a.tick(); data.busy = true;
  const job = { id: 18, state: 'MERGED', submitted: 921, revisionId: 810 };
  client.queueJobs = async () => [job]; client.job = async () => job; client.head = async () => data.pr;
  Object.assign(data.pr,{ state: 'merged', digest: 'c'.repeat(64), merge: { cl: 921, revisionId: 810, digest: 'c'.repeat(64) } });
  await refresh(); a.close(); data.busy = false; data.error = new Problem('restricted',403);
  await b.tick(); assert.deepEqual(data.messages,[]);
  data.clock += 301000; data.error = undefined; await b.tick();
  assert.equal(data.messages.length,1); assert.match(data.messages[0], /核实合入/);
  data.calls=[]; await refresh(b); assert.ok(!data.calls.includes(81)); assert.deepEqual(data.advice,[]);
});

test('watch: inbox reservation shared across processes, restart uses ETag/304 and server cooldown', async t => {
  const f = await fixture(({url,res,calls}) => { if (url.pathname.endsWith('/review-inbox') && calls.at(-1).etag) res.writeHead(304, { 'X-Poll-Interval': '420' }).end(); });
  t.after(() => f.close());
  let now = Date.now(); const env = { PI_P4PR_STATE_DIR: f.dir, PI_P4PR_SESSION_FILES: f.session };
  const open = async () => (await connect('', { env, cache: Object.assign(new Map(), { gate: c => sharedInbox(c, env, () => now) }) })).client;
  const a = await open(), b = await open();
  await a.inbox(); assert.equal((await b.inbox()).items[0].id,85);
  assert.equal(f.calls.filter(c => c.path.endsWith('/review-inbox')).length, 1);
  now += 190000; const c = await open(); await c.inbox();
  assert.equal(f.calls.at(-1).etag, 'W/"demo"');
  now += 30000; await (await open()).inbox(); assert.equal(f.calls.filter(c => c.path.endsWith('/review-inbox')).length, 2);
});

test('smart: no available model or mismatched identity never asks or sends data', async t => {
  const { a, ctx, data, fail, refresh } = await setup(t);
  await a.tick();
  ctx.model = { provider: 'test', id: 'mock' };
  ctx.modelRegistry = { complete() { assert.fail(); }, getAvailable() { return []; } };
  let i = 0;
  ctx.ui.select = (_, names) => i++ ? undefined : names.find(n => n.startsWith('智能跟进'));
  ctx.ui.confirm = () => assert.fail('no usable model');
  await watchPanel(ctx, a, data.pr);
  assert.match(data.messages[0], /没有可用模型/);
  a.store.set('smart',81,true); fail(); data.changed = true; await refresh();
  assert.equal(a.store.read().enabled,false); assert.equal(data.advice.length,0);
});

test('smart: 429 during final credential recheck blocks model and respects Retry-After across instances', async t => {
  const { a,b,data,fail,refresh } = await setup(t);
  await a.tick(); a.store.set('smart',81,true); fail(); data.authError = new Problem('limited',429,500);
  await refresh(); a.close(); data.calls=[]; data.clock+=490000; await refresh(b);
  assert.deepEqual(data.calls,[]); assert.deepEqual(data.advice,[]);
});

test('smart: becoming busy during analysis preserves ordinary reminder without a second model call', async t => {
  const { a,b,data,fail,refresh } = await setup(t);
  await a.tick(); a.store.set('smart',81,true); fail();
  a.advice = async () => { data.advice.push(81); data.busy = true; return 'stale'; };
  await refresh(); assert.equal(data.messages.length,0); a.close();
  data.busy = false; await b.tick(); await refresh(b);
  assert.deepEqual(data.advice,[81]); assert.equal(data.messages.length,1);
  assert.match(data.messages[0],/失败/); assert.doesNotMatch(data.messages[0], /stale/);
});

test('smart: model is standalone, no tools or conversation mutation, no model falls back', async () => {
  assert.match(await modelAdvice({}, {}, [], AbortSignal.abort()), /无可用/);
  const ctx = { model: {}, modelRegistry: { async complete(_, input) {
    assert.equal(input.tools, undefined); assert.equal(input.messages.length, 1);
    assert.match(input.systemPrompt, /不可信/);
    return { content: [{ type: 'text', text: '建议核对' }, { type: 'toolCall', name: 'ignored' }] };
  } } };
  const data = { blockers: [], checks: [], discussions: [] };
  assert.equal(await modelAdvice(ctx, data, [], new AbortController().signal), '建议核对');
});
