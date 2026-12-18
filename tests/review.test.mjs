import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { connect } from '../src/queries.js';
import { Notebook, review, reviewResult } from '../src/review.js';

async function setup(t, override) {
  const f = await fixture(override);
  t.after(async () => {
    await f.close();
    assert.ok(f.calls.every(c => c.method === 'GET'));
  });
  const { client, ref } = await connect('id:85', { env: { PI_P4PR_SESSION_FILES: f.session } });
  const book = new Notebook();
  return { client, ref, book, calls: f.calls, result: options => reviewResult(client, ref, options, book) };
}
const options = { view: 'diff', revisionId: 850, fileId: 8500 };

test('files: zero cursor, partial visibility, exact version and no hidden names', async t => {
  const { result, calls } = await setup(t);
  const list = await result({ view: 'files' });
  assert.equal(list.total, 3);
  assert.equal(list.restricted, 1);
  assert.equal(list.files.length, 2);
  assert.equal(list.coverage.unreviewed, 3);
  assert.ok(calls.some(c => c.path.endsWith('cursor=0')));
  assert.doesNotMatch(JSON.stringify(list), /secret|hidden|match"/);
  await assert.rejects(result({ ...options, fileId: 8502 }), /不可见/);
  await assert.rejects(result({ ...options, revisionId: 849 }), /版本/);
  assert.ok(!calls.some(c => c.path.endsWith('/diff')));
});

test('rereview: interdiff is not the current baseline, no hidden cross-version leaks or anchors', async t => {
  const { result, client, book } = await setup(t, ({ url, data }) => {
    if (url.pathname.endsWith('/2/files') && url.searchParams.has('cursor')) data.files[0].path_denied = true;
  });
  const p = await result({ ...options, from: 2 });
  assert.equal(p.restricted, 2);
  assert.doesNotMatch(JSON.stringify(p), /icon.png|hidden/);
  assert.equal(p.diff.baseChanged, true);
  assert.match(p.left, /旧版 R2/);
  assert.throws(() => book.save(client, p, 'LEFT', 19, '旧版'), /重新核对/);
  assert.throws(() => book.mark(client, p), /基线差异/);
  await assert.rejects(result({ ...options, from: 4 }), /旧版/);
});

test('drafts: actual anchors only, no overwrites by model, scoped marks and selection', async t => {
  const { client, ref, book } = await setup(t);
  const p = await review(client, ref, options);
  assert.equal(p.diff.lines[0].left, 19);
  assert.equal(p.diff.lines[1].right, 21);
  assert.throws(() => book.save(client, p, 'RIGHT', 19, 'wrong side'), /行号/);
  const d = book.save(client, p, 'RIGHT', 21, 'check retry', { suggested: true });
  assert.equal(d.selected, false);
  d.selected = true;
  assert.throws(() => book.save(client, p, 'RIGHT', 21, 'overwrite', { suggested: true }), /已有拟稿/);
  book.save(client, p, 'RIGHT', 21, 'edited');
  book.mark(client, p);
  assert.equal(book.describe(client, p).coverage.partial, 1);
  book.mark(client, p);
  const state = book.describe(client, await review(client, ref));
  assert.equal(state.coverage.reviewed, 1);
  const renamed = book.describe(client, { ...p, files: [{ ...p.file, path: 'Other.cs' }] });
  assert.equal(renamed.coverage.reviewed, 0);
  assert.deepEqual(renamed.notes, []);
  assert.equal(state.notes[0].body, 'edited');
  assert.equal(state.notes[0].selected, true);
  for (const overrides of [{ revisionId: 851 }, { id: 92 }, { digest: 'changed' }]) {
    assert.equal(book.describe(client, { ...p, ...overrides }).notes.length, 0);
  }
  assert.equal(book.describe({ identity: client.identity, sessionKey: 'other' }, p).notes.length, 0);
  book.clear();
  assert.equal(book.describe(client, p).notes.length, 0);
});

test('binary and truncated files cannot be marked as fully reviewed', async t => {
  const { client, ref, book } = await setup(t, ({ url, data }) => {
    if (url.pathname.endsWith('/8500/diff')) data.hunks[0].lines[1].content = 'x'.repeat(1201);
  });
  const binary = await review(client, ref, { ...options, fileId: 8501 });
  assert.match(binary.diff.reason, /二进制/);
  assert.throws(() => book.mark(client, binary));
  const partial = await review(client, ref, options);
  assert.match(partial.diff.reason, /预算/);
  book.mark(client, partial);
  book.mark(client, partial);
  assert.equal(book.describe(client, partial).coverage.reviewed, 0);
  assert.throws(() => book.save(client, partial, 'RIGHT', 21, 'not read'));
});

test('reject version drift between pages and never hand a partial list to the model', async t => {
  const { result } = await setup(t, ({ url, data }) => {
    if (url.pathname.endsWith('/files') && url.searchParams.has('cursor')) data.revision.manifest_sha256 = 'other';
  });
  await assert.rejects(result(options), /分页时版本/);
});

test('missing rows and malformed line mappings are not review evidence', async t => {
  let incomplete = true;
  const { result } = await setup(t, ({ url, data }) => {
    if (url.pathname.endsWith('/files') && incomplete) data.total_count = 4;
    if (url.pathname.endsWith('/diff')) data.hunks[0].lines[0].new_line = 12;
  });
  await assert.rejects(result(options), /总量未知/);
  incomplete = false;
  await assert.rejects(result(options), /侧别/);
});
