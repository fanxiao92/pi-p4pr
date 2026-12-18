import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, prs } from './fixture.mjs';
import { connect, query } from '../src/queries.js';
import { review, Notebook } from '../src/review.js';
import { pendingPreview } from '../src/pending.js';
import { publishBatch } from '../src/batch-review.js';
import { fingerprint } from '../src/operations.js';

async function setup(t) {
  const pending = { id: 88, pr_id: 85, reviewer_user: 'lin', revision_id: 850, state: 'pending', is_published: false,
    manifest_sha256: prs[3].head_manifest_sha256, version: 3, body_markdown: '已有整份说明' };
  const thread = { id: 90, pr_id: 85, pending_review_id: 88, is_published: false, anchor_revision_id: 850,
    anchor_logical_path: 'Reward.cs', anchor_side: 'RIGHT', anchor_start_line: 21, anchor_end_line: 21 };
  const comment = { pr_id: 85, review_id: 88, author_user: 'lin', is_published: false };
  const bundle = { review: pending, threads: [thread], comments: [
    { ...comment, id: 51, thread_id: 90, body_markdown: '外部行评\n第二段' },
    { ...comment, id: 52, thread_id: 36, body_markdown: '外部回复' }] };
  let reads = 0;
  const flags = {};
  const mock = await fixture(({ url, data }) => {
    if (url.pathname.endsWith('/reviews') && !flags.empty) data.reviews.push(pending);
    if (url.pathname.endsWith('/reviews/pending')) {
      if (++reads === 2 && flags.drift) bundle.comments[0].body_markdown = '他端修改';
      return bundle;
    }
  });
  t.after(async () => {
    await mock.close();
    assert.ok(mock.calls.every(c => c.method === 'GET'));
  });
  const { client, ref } = await connect('id:85', { env: { PI_P4PR_SESSION_FILES: mock.session } });
  const pr = await query(client, 'detail', ref);
  const p = await review(client, pr, { fileId: 8500, revisionId: 850 });
  const book = new Notebook();
  const first = book.save(client, p, 'RIGHT', 21, '勾选的意见');
  first.selected = true;
  book.save(client, p, 'LEFT', 19, '不应混入');
  return { flags, bundle, client, pr, book, env: { PI_P4PR_STATE_DIR: mock.dir }, preview: () => pendingPreview(client, pr, book), first };
}

test('review preview keeps selected local and all visible external contributions separate', async t => {
  const { preview, first } = await setup(t);
  const text = (await preview()).join('\n');
  assert.match(text, /勾选的意见[\s\S]*已有整份说明[\s\S]*外部行评[\s\S]*第二段[\s\S]*T36[\s\S]*外部回复/);
  assert.match(text, /合计 3 条.*不是最终发布数量/);
  assert.doesNotMatch(text, /不应混入|private-pending/);
  assert.ok(first.selected);
});

test('conditional fixture retains original body, reply and range and appends only the selected note', async t => {
  const { client, pr, book, env, bundle } = await setup(t);
  const items = [{ id: 51, path: 'Reward.cs', side: 'RIGHT', line: 21, end: 21, body: bundle.comments[0].body_markdown },
    { id: 52, thread: 36, body: bundle.comments[1].body_markdown }];
  let state = 'pending';
  client.reviewBatch = { conditional: true, verify() {}, attest: () => ({ complete: true, count: 2, version: 3 }),
    append(_, version, item) { assert.equal(version,3); items.push({ ...item, id: 53 }); },
    submit(_, id, version, action) { assert.deepEqual([id,version,action],[88,4,'commented']); state=action; },
    read: () => ({ state, items, version: 4, reviewId: 88, complete: true, revisionId: 850, bodyHash: fingerprint(bundle.review.body_markdown) }),
  };
  const ctx = { mode: 'tui',hasUI: true,ui: { confirm: () => true } };
  const r = await publishBatch(ctx,client,pr,book,{ env,signal: new AbortController().signal,show(lines) {
    assert.match(lines.join('\n'), /已有整份说明[\s\S]*RIGHT:21–21[\s\S]*T36[\s\S]*整份发布 3 条/);
    return true;
  } });
  assert.equal(r.state,'done'); assert.equal(items[2].body,'勾选的意见'); assert.equal(state,'commented');
});

test('no existing draft: preview does not allocate a server review', async t => {
  const { preview, flags } = await setup(t);
  flags.empty = true;
  assert.match((await preview()).join('\n'), /未见本人服务端草稿/);
});

test('missing thread, invisible path, mismatched user, or wrong revision: stop, do not leak text', async t => {
  const { preview, bundle } = await setup(t);
  const thread = bundle.threads.pop();
  await assert.rejects(preview(), /不完整/);
  thread.anchor_logical_path = 'hidden/secret.cs';
  bundle.threads.push(thread);
  await assert.rejects(preview(), e => !/secret|外部行评/.test(e.message) && /不完整/.test(e.message));
  thread.anchor_logical_path = 'Reward.cs';
  bundle.comments[0].author_user = 'other';
  await assert.rejects(preview(), /不完整/);
  bundle.review.revision_id--;
  await assert.rejects(preview(), /其他版本/);
});

test('unversioned external edit between reads invalidates preview and preserves selection', async t => {
  const { flags, preview, first } = await setup(t);
  flags.drift = true;
  await assert.rejects(preview(), /混合结果/);
  assert.equal(first.selected, true);
});
