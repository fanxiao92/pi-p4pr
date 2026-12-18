import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { p4Fixture } from './p4-fixture.mjs';
import { workflow } from './workflow-fixture.mjs';
import { discussionFixture } from './thread-fixture.mjs';
import { respond } from './fixture.mjs';

export async function flows(entry, register) {
  const clean = [], t = { after(fn) { clean.push(fn); } };
  const previous = { ...process.env };
  const f = await p4Fixture(t);
  const { workspace } = await import(new URL('./p4.js', entry));
  let registered, cmd, events, notices = [], picks = [], approve = false;
  const open = () => {
    registered = new Map(); events = new Map();
    register({ on: (name, fn) => events.set(name,fn), registerTool: d => registered.set(d.name,d), registerCommand(_, def) { cmd = def; } },
      (_, options) => workspace(f.dir, { ...options, run: f.run }));
  };
  const ctx = { mode: 'tui', cwd: f.dir, hasUI: true, isIdle: () => true, ui: {
    notify: text => notices.push(text), setStatus() {}, confirm: () => approve,
    select(_, choices) { const prefix = picks.shift(); return prefix && choices.find(x => x.startsWith(prefix)); },
    custom(factory) {
      let result;
      const component = factory({ terminal: { rows: 22 }, requestRender() {} }, { fg: (_,s) => s }, {}, r => { result = r; });
      const render = () => component.render(57).join('\n');
      if (render().includes('只读预览')) { component.handleInput('\x1b'); return result; }
      for (let i = 0; i < 150 && !render().includes('打开确认框'); i++) component.handleInput('\x1b[B');
      assert.match(render(), /打开确认框/); component.handleInput('\r'); return result;
    },
  } };
  const run = (name, args) => registered.get(name).execute('public',args,new AbortController().signal,undefined,ctx);
  const get = async args => {
    const r = await run('p4pr_query', args);
    assert.ok(!r.isError, r.content[0].text); return JSON.parse(r.content[0].text);
  };
  const stop = () => events?.get('session_shutdown')();
  const restart = () => { stop(); open(); };
  try {
    let created = false, offline = false;
    const rev = respond(new URL('http://127.0.0.1/api/v1/prs/81')).head_revision;
    const a = await workflow(t, {
      get(path, url, data, res, state) {
        if (offline) return res.writeHead(503).end();
        if (path === '/auth/me' && state.account) return { ...data, p4_user: state.account };
        if (path === '/streams/4/prs') return { stream_id: 4, pull_requests: created ? [state.pr] : [] };
        if (path === '/prs/81') return { pull_request: state.pr, head_revision: rev, revisions: [rev] };
        if (path === '/prs/81/revisions/1/check-runs') return { pr_id: 81, revision_id: 810, rev_number: 1, check_runs: [] };
        if (path.endsWith('/files')) return { revision: rev, total_count: 1, files: [{ id: 8100, revision_id: 810,
          logical_path: 'Game/file.cs', canonical_depot_path: f.path, shelf_base_rev: 5, materialization_supported: true,
          p4_type: 'text', action: 'edit', head_blob_sha256: createHash('sha256').update('GrantOnce();\n').digest('hex') }] };
      },
      write(path, body, res, method, state) {
        if (path === '/api/v1/streams/4/prs') {
          created = true;
          Object.assign(state.pr, { title: body.title, body_markdown: body.body_markdown, source_cl: 123, is_draft: body.is_draft });
          Object.assign(rev, { rev_number: 1, idempotency_key: body.idempotency_key, source_cl: 123 });
          offline = true; return res.destroy();
        }
        if (path === '/api/v1/prs/81/merge-queue' && method === 'POST') return res.writeHead(202).end(JSON.stringify({ merge_job: state.add() }));
        return res.writeHead(405).end();
      },
    });
    Object.assign(process.env, a.env); open();
    const { WatchStore } = await import(new URL('./watch-store.js',entry));
    new WatchStore(a.client, a.env).set('pause');
    const create = async () => {
      picks = ['原搁置','预览提审','新建默认正式'];
      await cmd.handler('cl 123', ctx);
    };
    await create(); assert.equal(a.state.writes.length,0); assert.match(notices.at(-1), /取消/);
    approve = true; await create(); assert.match(notices.at(-1), /未知/); assert.equal(a.state.writes.length,1);
    restart(); offline = false; f.stored[0].body = 'unrelated later shelf';
    a.state.account = 'someone-else'; await cmd.handler('u',ctx);
    assert.match(notices.at(-1), /身份/); assert.equal(a.ledger.list().length,1);
    a.state.account = undefined;
    await cmd.handler('u',ctx);
    assert.equal(a.ledger.list().length,0); assert.equal(a.ledger.list(true)[0].receipt,81);
    const params = { target: 'id:81', revisionId: 810, action: 'enqueue' };
    a.state.allow = false;
    assert.ok((await run('p4pr_manage',params)).isError); assert.equal(a.state.writes.length,1);
    a.state.allow = true;
    const result = await run('p4pr_manage',params);
    assert.match(result.content[0].text,/受理/);
    Object.assign(a.state.jobs[0], { state: 'MERGED', submitted_cl: 921 });
    Object.assign(a.state.pr, { state: 'merged', merged_cl: 921, merged_revision_id: 810, merged_manifest_sha256: rev.manifest_sha256 });
    assert.equal((await get({ view: 'detail', target: 'id:81' })).queue.verified,true);
    assert.equal(a.state.writes.length,2); stop();
    const b = await discussionFixture(); clean.push(() => b.close());
    Object.assign(process.env,b.env); open();
    const inbox = await get({ view: 'inbox' }); const target = `id:${inbox.items[0].id}`;
    const p = await get({ target, view: 'detail' });
    const reply = { target, revisionId: p.revisionId, action: 'reply', threadId: 36, body: '仅用替身核对已公开的回复。' };
    approve = false; assert.equal((await run('p4pr_discuss',reply)).details.state,'cancelled');
    b.state.allow = false; approve = true; assert.ok((await run('p4pr_discuss',reply)).isError);
    b.state.allow = true; b.state.drop = true; b.state.hideAfter = true;
    assert.ok((await run('p4pr_discuss',reply)).isError); assert.equal(b.state.writes,1);
    restart(); b.state.invisible = false;
    const { Journal } = await import(new URL('./journal.js',entry));
    const history = new Journal({ origin: b.origin, user: 'lin' }, b.env);
    b.state.account = 'someone-else'; await cmd.handler('u',ctx);
    assert.match(notices.at(-1), /身份/); assert.equal(history.list()[0].state,'unknown');
    b.state.account = undefined; await cmd.handler('u',ctx);
    assert.equal(history.list().length,0); assert.equal(history.list(true)[0].state,'done');
    const review = await get({ view: 'rereview' }); assert.equal(review.items[0].id,85);
    const diff = await get({ target, view: 'diff', revisionId: 850, fileId: 8500, from: 2 });
    assert.ok(diff.diff.lines.length); assert.equal(b.state.writes,1);
    console.log('PASS public flows: cancelled, account change, revoked roles, response loss, restart, changed shelf, queue/merge and rereview.');
  } finally {
    stop();
    for (const key of Object.keys(process.env).filter(k => k.startsWith('PI_P4PR_'))) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
    for (const fn of clean.reverse()) await fn();
  }
}
