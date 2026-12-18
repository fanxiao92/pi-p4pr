import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Cleanup, cleanupPlan } from '../src/cleanup.js';
import { p4Fixture } from './p4-fixture.mjs';
import { workflow } from './workflow-fixture.mjs';

const digest = (content, algorithm = 'sha256') => createHash(algorithm).update(content).digest('hex');
async function setup(t, future = false) {
  const f = await p4Fixture(t);
  const addition = join(f.dir, 'Added.cs'), removed = join(f.dir, 'Deleted.cs');
  f.opened.push({ path: `${f.stream}/Game/Added.cs`, action: 'add', type: 'text' },
    { path: `${f.stream}/Game/Deleted.cs`, action: 'delete', rev: '4', type: 'text' });
  const bodies = ['GrantOnce();\n','New();\n',undefined];
  await writeFile(f.file, bodies[0]); await writeFile(addition, bodies[1]);
  f.stored = f.opened.map((x,i) => ({ ...x, body: bodies[i] }));
  const actual = [6,1,5];
  const files = f.stored.map((x,i) => ({ id: i+1, revision_id: 810, canonical_depot_path: x.path, logical_path: x.path.slice(12),
    p4_type: x.type, action: x.action, shelf_base_rev: Number(x.rev || 0), materialization_supported: true,
    head_blob_sha256: x.body && digest(x.body) }));
  const a = await workflow(t, { get(path, url, data, res, state) {
    if (path === '/streams/4/prs') return { stream_id: 4, pull_requests: [state.pr] };
    if (path === '/prs/81') return { ...data, pull_request: state.pr, head_revision: { ...data.head_revision, source_cl: 123 },
      revisions: data.revisions.map(r => ({ ...r, source_cl: 123 })) };
    if (path.endsWith('/files')) return { ...data, files, total_count: files.length, next_cursor: undefined };
  } });
  a.state.pr.source_cl = 123;
  const merge = () => {
    Object.assign(a.state.pr, { state: 'merged', merged_cl: 920, merged_revision_id: 810, merged_manifest_sha256: a.state.pr.head_manifest_sha256 });
    a.state.add('MERGED').submitted_cl = 920;
  };
  if (!future) merge();
  const ref = await a.target();
  f.mutate = (cmd, rows, args) => {
    if (cmd === 'describe' && args.at(-1) === '920') {
      const row = { status: 'submitted', change: '920', user: 'merge-bot' };
      f.stored.forEach((x,i) => Object.assign(row, { [`depotFile${i}`]: x.path, [`type${i}`]: x.type, [`action${i}`]: x.action,
        [`rev${i}`]: String(actual[i]), [`digest${i}`]: x.body && digest(x.body, 'md5') }));
      return [row];
    }
  };
  f.stored.forEach((x,i) => { if (x.body) f.base.set(`${x.path}#${actual[i]}`, x.body); });
  const work = await f.open(), cleanup = new Cleanup(a.env);
  const state = { writes: [], opened: true, generation: 'shelf-A', shelf: true, cl: true, have: [] };
  const guard = {
    isolated: true, generation: () => state.generation,
    verify(plan, done) { return state.generation === plan.generation && done.length === state.writes.length; },
    async conditionalStep(plan, step, files) {
      assert.equal(plan.generation, state.generation);
      if (state.fail === step) throw Error('lost');
      if (step === 'release') state.opened = false;
      if (step === 'have') state.have = files.map(x => x.rev).sort();
      if (step === 'shelf') state.shelf = false;
      if (step === 'empty') state.cl = false;
      state.writes.push(step); state.onStep?.(step);
    },
  };
  const request = (options = {}, owner = cleanup) => owner.request(a.ctx, a.client, work, ref, { ...a.options, future, keep: false, ...options });
  return { ...a, f, cleanup, guard, work, actual, ref, request, merge, removed, addition, local: state };
}

test('cleanup: native path only previews submitted files and never grants or writes without generation proof', async t => {
  const a = await setup(t); let preview;
  a.ctx.ui.confirm = () => assert.fail('no confirmation for disabled path');
  const result = await a.request({ show: (lines, readOnly) => { assert.ok(readOnly); preview = lines; return true; } });
  assert.equal(result.state, 'preview'); assert.match(preview.join('\n'), /删除搁置.*\n.*删除空 CL/);
  assert.match(preview.join('\n'), /#4 → #5/); assert.equal(a.state.writes.length, 0);
  a.actual[2] = 6;
  await assert.rejects(cleanupPlan(a.client,a.work,a.ref), /删除基线/);
});

test('cleanup: all paths or none, re-edit and replacement invalidate whole preview; keep files and shelf', async t => {
  const a = await setup(t); a.work.guard = a.guard;
  await writeFile(a.addition, 'later'); await assert.rejects(a.request(), /不一致/);
  await writeFile(a.addition, 'New();\n');
  a.ctx.ui.confirm = () => { a.local.generation = 'shelf-B'; return true; };
  await assert.rejects(a.request(), /变化/); assert.deepEqual(a.local.writes, []);
  a.ctx.ui.confirm = () => true;
  assert.equal((await a.request({ keep: true })).state, 'done');
  assert.deepEqual(a.local.writes, ['release','have']); assert.deepEqual(a.local.have,[1,5,6]);
  assert.ok(a.local.shelf && a.local.cl); assert.equal(await readFile(a.addition,'utf8'),'New();\n');
  await assert.rejects(stat(a.removed), { code: 'ENOENT' });
});

test('cleanup: sync failure stops with persistent marker and exact completed operations', async t => {
  const a = await setup(t); a.work.guard = a.guard; a.local.fail = 'have';
  const r = await a.request(); assert.equal(r.state, 'unknown'); assert.deepEqual(r.done, ['release:0']);
  assert.ok(a.local.shelf && a.local.cl); assert.equal(a.local.opened,false);
  await assert.rejects(a.request({}, new Cleanup(a.env)), /重放/);
  assert.deepEqual(a.local.writes, ['release']);
});

test('cleanup: preauthorization off by default, revoke, restart, generation change and cancellation during execution', async t => {
  const a = await setup(t,true); const owner = a.cleanup;
  assert.equal((await a.request()).state, 'preview'); assert.ok(!owner.has(a.client,a.ref));
  a.work.guard = a.guard; await a.request(); owner.revoke(a.client,a.ref);
  assert.ok(!owner.has(a.client,a.ref)); await a.request();
  assert.ok(!new Cleanup(a.env).has(a.client,a.ref));
  const other = new Cleanup(a.env); await a.request({}, other);
  a.merge(); const p = await a.target(); a.local.onStep = () => owner.revoke(a.client,p);
  const r = await owner.observe(p,a.client); assert.equal(r.state,'partial');
  assert.equal((await other.observe(p,a.client)).state,'blocked'); assert.deepEqual(a.local.writes,['release']);
});

test('cleanup: clean stop permits a new manual confirmation only for the verified remaining steps', async t => {
  const a = await setup(t,true); a.work.guard = a.guard; await a.request();
  a.merge(); const p = await a.target(); a.local.onStep = () => a.cleanup.revoke(a.client,p);
  assert.equal((await a.cleanup.observe(p,a.client)).state,'partial');
  const other = new Cleanup(a.env);
  const resume = () => a.request({ future: false, show: lines => {
    assert.match(lines.join('\n'), /不会重做：release:0/); assert.match(lines.at(-1),/删除空 CL/); return true;
  } }, other);
  a.ctx.ui.confirm = () => false;
  assert.equal((await resume()).state,'cancelled'); assert.deepEqual(a.local.writes,['release']);
  a.ctx.ui.confirm = () => true;
  assert.equal((await resume()).state,'done');
  assert.deepEqual(a.local.writes,['release','have','shelf','empty']);
  await assert.rejects(resume(), /重放/);
});

test('cleanup: replacement or changed revision invalidates a preauthorization before any step', async t => {
  const a = await setup(t,true); a.work.guard = a.guard;
  await a.request(); assert.equal((await a.cleanup.observe({ ...a.ref, revisionId: 811 },a.client)).state,'expired');
  await a.request(); a.local.generation = 'new'; a.merge();
  assert.equal((await a.cleanup.observe(await a.target(),a.client)).state,'blocked');
  assert.deepEqual(a.local.writes,[]);
});

test('cleanup: one automatic attempt across instances; no sync when disabled; disk never overwritten', async t => {
  const a = await setup(t,true), other = new Cleanup(a.env); a.work.guard = a.guard;
  await a.request({ sync: false }); await a.request({ sync: false }, other);
  a.merge(); const p = await a.target();
  const out = await Promise.all([a.cleanup.observe(p,a.client),other.observe(p,a.client)]);
  assert.deepEqual(out.map(r => r.state).sort(), ['blocked','done']);
  assert.deepEqual(a.local.writes, ['release','shelf','empty']); assert.ok(!a.local.shelf && !a.local.cl);
  assert.equal(await readFile(a.f.file,'utf8'), 'GrantOnce();\n');
  assert.equal(await a.cleanup.observe(p,a.client), undefined);
});
