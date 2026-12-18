import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { p4Fixture } from './p4-fixture.mjs';
import { workflow } from './workflow-fixture.mjs';
import { previewCL } from '../src/author.js';
import { authorEvidence, deliver, promote } from '../src/delivery.js';
import { Ledger } from '../src/operations.js';

const hash = s => createHash('sha256').update(s).digest('hex');
async function setup(t, existing = false) {
  const f = await p4Fixture(t), work = await f.open();
  const revisions = [], files = new Map();
  let pr;
  function append(body, content) {
    const n = revisions.length + 1;
    const revision = { id: 700 + n, rev_number: n, stream_id: 4, pr_id: 81, source_cl: 123,
      idempotency_key: body.idempotency_key, manifest_sha256: hash(`manifest${n}`) };
    files.set(n, { revision, files: [{ id: 30 + n, revision_id: revision.id, canonical_depot_path: f.path,
      logical_path: 'Game/file.cs', p4_type: 'text', materialization_supported: true, shelf_base_rev: 5, action: 'edit', head_blob_sha256: hash(content) }], total_count: 1 });
    revisions.push(revision);
    pr = { id: 81, stream_id: 4, pr_number: 7, source_cl: 123, author_user: 'lin', state: 'open',
      title: body.title ?? pr.title, body_markdown: body.body_markdown ?? pr.body_markdown, is_draft: body.is_draft ?? pr.is_draft,
      head_revision_id: revision.id, head_manifest_sha256: revision.manifest_sha256, version: n };
    return revision;
  }
  if (existing) append({ title: '原文案', body_markdown: '原描述', is_draft: true }, 'Old();\n');
  const service = await workflow(t, {
    get(path, url, data, res, state) {
      if (state.offline) return res.writeHead(503).end();
      if (path === '/streams/4/prs') return { stream_id: 4, pull_requests: pr ? [pr] : [] };
      if (path === '/prs/81') return { pull_request: pr, head_revision: revisions.at(-1), revisions };
      if (path.endsWith('/files')) return files.get(Number(path.split('/').at(-2)));
    },
    write(path, body, res, method, state) {
      if (method === 'PATCH') { pr.is_draft = body.is_draft; pr.version++; return res.end(JSON.stringify({ pull_request: pr })); }
      const revision = append(body, f.stored[0].body);
      if (state.drop) { state.offline = true; return res.destroy(); }
      return res.writeHead(201).end(JSON.stringify({ pull_request: pr, head_revision: revision, revision }));
    },
  });
  const run = async (source = 'shelf', mode = 'open') => {
    const preview = await previewCL(work, 123, { source });
    return deliver(service.ctx, service.client, work, preview, preview.draft, { ...service.options, mode });
  };
  return { ...service, f, work, run, append, pr: () => pr };
}

test('author delivery: create draft from original shelf; identical recheck skips; promote separately', async t => {
  const a = await setup(t);
  const r = await a.run('shelf', 'draft');
  assert.match(r.message, /草稿.*R1/);
  assert.equal(a.state.writes[0].path, '/api/v1/streams/4/prs');
  assert.equal(a.state.writes[0].body.idempotency_key, a.ledger.list(true)[0].id);
  assert.equal((await a.run()).state, 'unchanged');
  const p = await a.client.head({ id: 81 });
  const out = await promote(a.ctx, a.client, { ...p, identity: a.client.identity }, a.options);
  assert.match(out.message, /正式/);
  assert.deepEqual(a.state.writes[1].body, { is_draft: false });
  assert.equal(a.state.writes.length, 2);
});

test('author delivery: push preserves draft and metadata, no duplicate after lost response, historical evidence on restart', async t => {
  const a = await setup(t, true);
  a.state.drop = true;
  await assert.rejects(a.run(), /未知/);
  assert.equal(a.state.writes[0].path, '/api/v1/prs/81/revisions');
  assert.deepEqual(Object.keys(a.state.writes[0].body).sort(), ['idempotency_key','source_cl']);
  assert.equal(a.pr().title, '原文案'); assert.equal(a.pr().is_draft, true);
  a.state.offline = false;
  a.f.stored[0].body = 'replaced'; a.append({}, 'replaced');
  const fresh = await a.open(), ledger = new Ledger(fresh, a.env);
  const proof = await authorEvidence(fresh, ledger.list()[0]);
  assert.match(proof.evidence, /历史 R2.*当前 R3/);
  await assert.rejects(a.run(), /未完成/);
  assert.equal(a.state.writes.length, 1);
});

test('author delivery: first shelf + create one confirmation, lost create response reconciled without consulting current shelf', async t => {
  const a = await setup(t); let confirms = 0;
  a.f.stored = []; a.work.canShelve = true;
  a.ctx.ui.confirm = () => { confirms++; return true; };
  a.work.firstShelf = async () => { a.f.stored = [{ ...a.f.opened[0], body: 'GrantLater();\n' }]; };
  a.state.drop = true;
  await assert.rejects(a.run('local'), /已搁置/);
  assert.equal(confirms, 1); assert.equal(a.state.writes.length, 1);
  a.state.offline = false; a.f.stored[0].body = 'new shelf';
  const proof = await authorEvidence(await a.open(), a.ledger.list()[0]);
  assert.match(proof.evidence, /正式.*R1/);
  assert.equal(a.ledger.list(true).find(r => r.action === 'shelve').state, 'done');
});

test('author delivery: no overwrite without conditional capability; separate replace stops before creating', async t => {
  const a = await setup(t);
  await assert.rejects(a.run('local'), /条件覆盖/);
  a.work.replaceIfUnchanged = async () => { a.f.stored[0].body = 'GrantLater();\n'; };
  assert.match((await a.run('local')).message, /另行提审/);
  assert.equal(a.state.writes.length, 0);
});

test('author delivery: another source CL selected after confirmation must not inherit authorization', async t => {
  const a = await setup(t,true);
  a.ctx.ui.confirm = () => { a.pr().source_cl = 777; return true; };
  await assert.rejects(a.run());
  assert.equal(a.state.writes.length,0); assert.equal(a.ledger.list(true).length,0);
});

test('author delivery: cancellation, changed disk, head drift and queue lock stop before POST', async t => {
  const a = await setup(t, true);
  a.ctx.ui.confirm = () => false; assert.equal((await a.run()).state, 'cancelled');
  a.ctx.ui.confirm = async () => { await writeFile(a.f.file, 'new'); return true; };
  await assert.rejects(a.run(), /变化/);
  a.ctx.ui.confirm = () => { a.append({}, 'concurrent'); return true; };
  await assert.rejects(a.run(), /变化/);
  a.state.add('SUBMITTING'); await assert.rejects(a.run(), /队列/);
  assert.equal(a.state.writes.length, 0);
});
