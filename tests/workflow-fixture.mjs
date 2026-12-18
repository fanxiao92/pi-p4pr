import { fixture, prs } from './fixture.mjs';
import { connect, query } from '../src/queries.js';
import { Ledger } from '../src/operations.js';

export async function workflow(t, custom = {}) {
  const pr = { ...prs[0], is_draft: false, body_markdown: 'original', version: 1 };
  const state = { pr, jobs: [], writes: [], allow: true, mergeable: true };
  state.add = (status = 'QUEUED') => {
    const job = { id: state.jobs.length + 41, revision_id: pr.head_revision_id, stream_id: 4, pr_id: 81,
      enqueued_by_user: 'lin', state: status };
    state.jobs.push(job);
    return job;
  };
  const f = await fixture(({ url, data, res }) => {
    const path = url.pathname.slice(7);
    const alt = custom.get?.(path, url, data, res, state);
    if (alt || res.writableEnded) return alt;
    if (path === '/auth/me') return { ...data, scopes: state.allow ? ['pr:read','pr:write'] : ['pr:read'], user: { is_bot: false, is_active: true },
      memberships: [{ stream_role: 'contributor', p4_user: 'lin', stream_id: 4 }] };
    if (path === '/prs/81') return { ...data, pull_request: pr, head_revision: { ...data.head_revision, id: pr.head_revision_id } };
    if (path === '/prs/81/mergeability') return { ...data, mergeable: state.mergeable, blockers: state.mergeable ? [] : data.blockers };
    if (path === '/streams/4/merge-queue') return { stream_id: 4, jobs: state.jobs.filter(j => url.searchParams.get('active_only') !== 'true' || !['CANCELLED','FAILED','MERGED'].includes(j.state)) };
    if (path.startsWith('/merge-jobs/')) return { merge_job: state.jobs.find(j => path === `/merge-jobs/${j.id}`) };
  }, (path, body, res, method) => {
    state.writes.push({ method, path, body });
    if (custom.write) return custom.write(path, body, res, method, state);
    const job = method === 'POST' ? state.add() : Object.assign(state.jobs.at(-1), { state: 'CANCELLED' });
    if (state.drop) return res.destroy();
    res.writeHead(method === 'POST' ? 202 : 200).end(JSON.stringify({ merge_job: job }));
    if (state.vanish) state.jobs = [];
  });
  t.after(() => f.close());
  const env = { PI_P4PR_SESSION_FILES: f.session, PI_P4PR_STATE_DIR: f.dir, PI_P4PR_QUEUE_WRITES: '1', PI_P4PR_AUTHOR_WRITES: '1' };
  const open = async () => (await connect('', { env })).client;
  const client = await open();
  const target = () => query(client, 'detail', { id: 81 });
  const ctx = { mode: 'tui', hasUI: true, ui: { confirm: async () => true } };
  const options = { env, show: async () => true, signal: new AbortController().signal };
  return { ...f, state, env, client, open, target, ctx, options, ledger: new Ledger(client, env) };
}
