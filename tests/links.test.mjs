import test from 'node:test';
import assert from 'node:assert/strict';
import { Client, profiles } from '../src/api.js';
import { fixture } from './fixture.mjs';
import { sourceLinks } from '../src/author.js';
import { p4Fixture } from './p4-fixture.mjs';

const identity = { user: 'lin', stream: '//demo/main', server: 'test.invalid:1666', serverId: 'dev' };
async function setup(t, mutate) {
  const service = await fixture(({ url, data, res }) => {
    const path = url.pathname.slice('/api/v1'.length);
    const value = structuredClone(data);
    if (value?.pull_request) {
      const p = value.pull_request;
      value.revisions = [1, 2, 3].map(n => ({ ...value.head_revision, rev_number: n,
        id: p.head_revision_id - 3 + n, source_cl: n === 3 ? p.source_cl : n === 2 ? 123 : 900 + p.id,
        idempotency_key: 'never-forward', source_cl_description: 'private CL details' }));
    }
    mutate?.(path, value, res);
    return value;
  });
  t.after(() => service.close());
  const [profile] = await profiles({ PI_P4PR_SESSION_FILES: service.session });
  const client = await new Client(profile).verify();
  return { client, calls: service.calls };
}

test('links: previous CL survives source replacement; retain open, draft and closed candidates across pages', async t => {
  const { client, calls } = await setup(t);
  const result = await client.sourceHistory(identity, 123);
  assert.equal(result.status, 'multiple');
  assert.deepEqual(result.items.map(x => [x.id, x.state, x.cl, x.matched]), [
    [81, 'open', 770, [2]], [72, 'draft', 723, [2]], [32, 'closed', 902, [2]]]);
  assert.equal(result.scanned, 3);
  assert.doesNotMatch(JSON.stringify(result), /private CL|never-forward/);
  assert.ok(calls.every(c => c.method === 'GET' && !c.path.includes('source_cl=') && !c.path.includes('/streams/8/')));
  assert.ok(calls.some(c => c.path.includes('state=all') && c.path.includes('author=lin')));
});

test('links: current, closed and unobserved sources never imply permission to create', async t => {
  const { client } = await setup(t);
  const active = await client.sourceHistory(identity, 770);
  assert.equal(active.status, 'active');
  assert.deepEqual(active.items[0].matched, [3]);
  assert.equal((await client.sourceHistory(identity, 902)).status, 'historical');
  const none = await client.sourceHistory(identity, 456);
  assert.equal(none.status, 'unobserved');
  assert.match(none.note, /不能.*新建/);
});

test('links: cap history reads, check the current match first and report incomplete coverage', async t => {
  const entries = Array.from({ length: 51 }, (_, i) => ({ id: 1000 + i, stream_id: 4, pr_number: i + 1,
    title: `PR ${i}`, author_user: 'lin', source_cl: i === 50 ? 123 : 200 + i, state: 'open',
    head_revision_id: i + 6000, head_manifest_sha256: 'd'.repeat(64) }));
  const service = await fixture(({ url }) => {
    if (url.pathname.endsWith('/streams/4/prs')) return { stream_id: 4, pull_requests: entries };
    const p = entries.find(p => url.pathname.endsWith(`/prs/${p.id}`));
    if (!p) return;
    const head = { id: p.head_revision_id, stream_id: 4, pr_id: p.id, rev_number: 1,
      source_cl: p.source_cl, manifest_sha256: p.head_manifest_sha256 };
    return { pull_request: p, head_revision: head, revisions: [head] };
  });
  t.after(() => service.close());
  const [profile] = await profiles({ PI_P4PR_SESSION_FILES: service.session });
  const client = await new Client(profile).verify();
  const result = await client.sourceHistory(identity, 123);
  assert.equal(result.scanned, 50);
  assert.equal(result.total, 51);
  assert.equal(result.status, 'partial');
  assert.equal(result.items[0].id, 1050);
  assert.match(result.note, /不完整/);
  const reads = service.calls.filter(c => /\/prs\/\d+$/.test(c.path));
  assert.equal(reads.length, 50);
  assert.match(reads[0].path, /\/1050$/);
});

test('links: mismatched user, server, port or stream stop before reading PRs', async t => {
  const { client, calls } = await setup(t);
  for (const patch of [{ user: 'other' }, { serverId: 'wrong' }, { server: 'other:1666' }, { stream: '//demo/dev' }]) {
    await assert.rejects(client.sourceHistory({ ...identity, ...patch }, 123), /账号|服务器|Stream/);
  }
  assert.ok(!calls.some(c => c.path.includes('/prs')));
});

test('links: partial revision data, same-number foreign PRs and a moving head fail closed', async t => {
  for (const change of [d => d.revisions.shift(), d => { d.revisions[1].pr_id++; }, d => { delete d.revisions[0].source_cl; },
    d => { d.pull_request.author_user = 'foreign'; }, d => { d.pull_request.head_revision_id++; },
    d => { d.revisions[2].source_cl++; }]) {
    const { client } = await setup(t, (path, value) => { if (path === '/prs/72') change(value); });
    await assert.rejects(client.sourceHistory(identity, 456));
  }
});

test('links: check local ownership before remote lookup and again after, without reading file contents', async t => {
  const f = await p4Fixture(t), work = await f.open();
  let opened = 0;
  const { client } = await setup(t);
  const get = async () => { opened++; return client; };
  await assert.rejects(sourceLinks(work, 999, get), /Pending/);
  assert.equal(opened, 0);
  assert.equal((await sourceLinks(work, 123, get)).items.length, 3);
  await assert.rejects(sourceLinks(work, 123, async () => {
    f.mutate = cmd => cmd === 'changes' ? [] : undefined;
    return client;
  }), /Pending/);
  assert.ok(f.calls.every(c => !['print', 'fstat'].includes(c.cmd)));
});

test('links: inactive stream, partial access and changed author lists are not a clean lookup', async t => {
  for (const condition of ['inactive', 'forbidden', 'moved']) {
    let seen = 0;
    const { client } = await setup(t, (path, data, res) => {
      if (condition === 'inactive' && path === '/streams') data.streams[0].is_active = false;
      if (condition === 'forbidden' && path === '/prs/32') res.writeHead(403).end();
      if (condition === 'moved' && data?.pull_requests?.[0]?.id === 81 && ++seen === 2) data.pull_requests[0].source_cl++;
    });
    await assert.rejects(client.sourceHistory(identity, 456), /Stream|访问受限|变化/);
  }
});
