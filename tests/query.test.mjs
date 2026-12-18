import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { connect, query, detailLines } from '../src/queries.js';

async function isolated(t, override) {
  const f = await fixture(override);
  t.after(() => f.close());
  const env = { PI_P4PR_SESSION_FILES: f.session };
  return { ...f, options: { env, cache: new Map() } };
}

test('the panel and query entry resolve the same blocker, attempt and location', async t => {
  const { options, calls } = await isolated(t);
  const { client } = await connect('', options);
  const list = await query(client, 'mine');
  const p = await query(client, 'detail', list.items[0]);
  const target = await connect('4#7', options);
  const direct = await query(target.client, 'detail', target.ref);
  assert.deepEqual(detailLines(p), detailLines(direct));
  assert.match(p.next, /失败/);
  assert.match(detailLines(p).join('\n'), /inventory-tests · 第 2 次 · failure[\s\S]*Tests\/Reward.cs:42/);
  assert.doesNotMatch(JSON.stringify(p), /private-pending/);
  assert.ok(calls.every(c => c.method === 'GET'));
});

test('same number requires explicit stream choice, cancel never opens a PR', async t => {
  const { options, calls } = await isolated(t);
  await assert.rejects(connect('#7', options), /4#7、8#7/);
  await assert.rejects(connect('#7', { ...options, select: async () => undefined }), /取消/);
  assert.ok(calls.every(c => !c.path.startsWith('/api/v1/prs/')));
  const { ref } = await connect('#7', { ...options, select: async (_, list) => list[1] });
  assert.equal(ref.id, 85);
});

test('rereview is a filtered inbox, including a genuinely empty result', async t => {
  const { options, calls } = await isolated(t, ({ url, data }) => {
    if (url.pathname.endsWith('/review-inbox')) data.items[0].reasons = ['thread_replied_by_other'];
  });
  const { client } = await connect('', options);
  assert.equal((await query(client, 'rereview')).items.length, 0);
  assert.match((await query(client, 'inbox')).items[0].why, /新回复/);
  assert.equal(calls.filter(c => c.path.endsWith('/review-inbox')).length, 1);
});

test('untrusted fixture text: no terminal escapes, tokens, server error body or fake success', async t => {
  const { options } = await isolated(t, ({ url, data, res, token }) => {
    if (url.pathname.endsWith('/check-runs')) data.check_runs[0].output_summary_md = `\x1b[31munsafe\x1b[0m\n${token}`;
    if (url.pathname.endsWith('/mergeability')) res.writeHead(403).end('hidden-detail');
  });
  const { client, ref } = await connect('id:81', options);
  const result = await query(client, 'detail', ref);
  assert.match(result.checks[0].evidence, /^unsafe \[已隐藏\]$/);
  assert.doesNotMatch(JSON.stringify(result), /hidden-detail|\\u001b/);
  assert.equal(result.mergeable, undefined);
  assert.match(result.next, /不可用/);
});
