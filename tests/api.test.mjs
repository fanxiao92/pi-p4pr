import test from 'node:test';
import assert from 'node:assert/strict';
import { Client, profiles, targetOf, selectProfile } from '../src/api.js';
import { fixture, prs } from './fixture.mjs';

async function setup(t, override) {
  const f = await fixture(override);
  t.after(() => f.close());
  const [profile] = await profiles({ PI_P4PR_SESSION_FILES: f.session });
  const cache = new Map();
  const client = new Client(profile, { cache });
  return { ...f, profile, cache, client };
}

test('mine: follows cursors, keeps active drafts but not closed ones, no mutations', async t => {
  const { client, calls } = await setup(t);
  await client.verify();
  const result = await client.mine();
  assert.deepEqual(result.items.map(x => x.id), [81, 72]);
  assert.equal(result.items[1].state, 'draft');
  assert.ok(calls.some(c => c.path.includes('author=lin&cursor=2')));
  assert.ok(calls.every(c => c.method === 'GET'));
});

test('discussion: never forward unpublished replies, keep outdated and resolved separate', async t => {
  const { client } = await setup(t);
  await client.verify();
  const p = await client.detail({ id: 81 });
  assert.equal(p.discussions[0].outdated, true);
  assert.equal(p.discussions[0].resolved, false);
  assert.equal(p.discussions[0].last, '超时重试时会重复提交吗？');
});

test('failure: match revision, latest attempt and annotated location', async t => {
  const { client, calls } = await setup(t);
  await client.verify();
  const p = await client.detail({ id: 81 });
  assert.equal(p.approvals, 1);
  assert.equal(p.required, 2);
  assert.equal(p.mergeable, false);
  assert.match(p.checks[0].evidence, /ReconnectTest/);
  assert.equal(p.checks[0].locations[0].path, 'Tests/Reward.cs');
  assert.equal(p.checks[0].locations[0].line, 42);
  assert.ok(calls.some(c => c.path.endsWith('/revisions/3/check-runs?latest_only=true')));
});

test('target: stream number != PR ID; ambiguous and foreign links do not select a credential', async t => {
  const { client, origin, profile, calls } = await setup(t);
  assert.throws(() => targetOf('7'), /全局ID/);
  await assert.rejects(selectProfile([profile], targetOf('https://other.invalid/streams/4/prs/81')), /站点/);
  assert.equal(calls.length, 0);
  await client.verify();
  assert.deepEqual((await client.resolve(targetOf('#7'))).map(p => p.id), [81, 85]);
  assert.equal((await client.resolve(targetOf('8#7')))[0].id, 85);
  await assert.rejects(client.head({ id: 85, streamId: 4 }), /不符/);
  assert.equal((await client.head({ id: 85 })).url, `${origin}/streams/8/prs/85`);
});

test('changing head during drill-down discards mixed results', async t => {
  let seen = false;
  const { client } = await setup(t, ({ url, data }) => {
    if (!url.pathname.endsWith('/prs/81')) return;
    if (seen) return { pull_request: { ...prs[0], head_revision_id: 811 }, head_revision: { ...data.head_revision, id: 811 } };
    seen = true;
  });
  await client.verify();
  await assert.rejects(client.detail({ id: 81 }), /版本发生变化/);
});

test('403 scope: partial list and missing checks are not empty success', async t => {
  const { client } = await setup(t, ({ url, res }) => {
    if (/streams\/4\/prs|check-runs/.test(url.pathname)) res.writeHead(403).end('private error');
  });
  await client.verify();
  const list = await client.mine();
  assert.equal(list.items.length, 0);
  assert.match(list.warnings[0], /受限/);
  const p = await client.detail({ id: 85 });
  assert.equal(p.checks, undefined);
  assert.equal(p.mergeable, undefined);
  assert.match(p.warnings[0], /Checks/);
});

test('inbox: coalesce, honor cooldown and 304, do not reuse for another session', async t => {
  const { client, calls, cache, profile } = await setup(t, ({ url, calls, res }) => {
    if (url.pathname.endsWith('/review-inbox') && calls.at(-1).etag) res.writeHead(304, { 'X-Poll-Interval': '420' }).end();
  });
  await client.verify();
  const [a, b] = await Promise.all([client.inbox(), client.inbox()]);
  assert.equal(a.items[0].rereview, true);
  assert.deepEqual(a, b);
  await client.inbox();
  assert.equal(calls.length, 2);
  const entry = cache.get(client.identity);
  entry.next = 0;
  assert.equal((await client.inbox()).items[0].rev, 3);
  assert.equal(calls.at(-1).etag, 'W/"demo"');
  assert.ok(entry.next - Date.now() > 410000);
  await assert.rejects(new Client({ ...profile, token: 'wrong' }, { cache }).verify(), /登录已失效/);
});

test('429 does not bypass cooldown on manual refresh', async t => {
  const { client, calls } = await setup(t, ({ url, res }) => {
    if (url.pathname.endsWith('/review-inbox')) res.writeHead(429, { 'Retry-After': '301' }).end();
  });
  await client.verify();
  await assert.rejects(client.inbox(), /301/);
  await assert.rejects(client.inbox(), /301/);
  assert.equal(calls.length, 2);
});

test('no session, wrong account and redirects are fail-closed', async t => {
  await assert.rejects(profiles({ PI_P4PR_SESSION_FILES: '' }), /p4pr auth login/);
  const { client, profile, calls } = await setup(t, ({ url, res }) => {
    if (url.pathname.endsWith('/streams')) res.writeHead(302, { Location: '/forbidden' }).end();
  });
  await assert.rejects(new Client({ ...profile, user: 'other' }).verify(), /不符/);
  await client.verify();
  await assert.rejects(client.streams(), /无法读取/);
  assert.equal(calls.length, 3);
});
