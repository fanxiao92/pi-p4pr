import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const streams = [
  { id: 4, stream_path: '//demo/main', is_active: true, p4_port: 'ssl:test.invalid:1666', p4_server_id: 'dev' },
  { id: 8, stream_path: '//demo/dev', is_active: true },
];
export const prs = [
  { id: 81, stream_id: 4, pr_number: 7, title: '修复奖励重复领取', author_user: 'lin', source_cl: 770, state: 'open' },
  { id: 72, stream_id: 4, pr_number: 6, title: '同步存档', author_user: 'lin', is_draft: true, state: 'open', source_cl: 723 },
  { id: 32, stream_id: 4, pr_number: 5, title: '旧草稿', author_user: 'lin', is_draft: true, state: 'closed', source_cl: 902 },
  { id: 85, stream_id: 8, pr_number: 7, title: '重连后恢复进度', author_user: 'mei', source_cl: 912, state: 'open' },
].map(p => ({ ...p, head_revision_id: p.id * 10, head_manifest_sha256: String(p.id).repeat(32) }));

export function respond(url) {
  const path = url.pathname.replace(/^\/api\/v1/, '');
  if (path === '/auth/me') return { p4_user: 'lin', scopes: ['pr:read'] };
  if (path === '/streams') return { streams };
  if (path === '/me/review-inbox') {
    const p = prs[3];
    return { user: 'lin', min_poll_interval_sec: 180, count: 1, items: [{ ...p, pr_id: p.id,
      stream_path: streams[1].stream_path, head_rev_number: 3, reasons: ['rereview_after_veto'] }] };
  }
  const [, section, key, ...tail] = path.split('/');
  const action = tail.join('/');
  if (section === 'streams') {
    const stream_id = Number(key);
    if (action === 'merge-queue') return { stream_id, jobs: [] };
    const author = url.searchParams.get('author');
    const list = prs.filter(p => p.stream_id === stream_id && (!author || p.author_user === author));
    const start = Number(url.searchParams.get('cursor') || 0);
    return { stream_id, pull_requests: list.slice(start, start + 1), next_cursor: start+1 < list.length ? start+1 : undefined };
  }
  const p = prs.find(x => x.id === Number(key));
  if (section !== 'prs' || !p) return;
  const ref = { pr_id: p.id, revision_id: p.head_revision_id };
  const rev = { id: ref.revision_id, pr_id: p.id, stream_id: p.stream_id, source_cl: p.source_cl, rev_number: 3, manifest_sha256: p.head_manifest_sha256 };
  const previous = { ...rev, id: rev.id - 1, rev_number: 2, source_cl: p.id === 81 ? 123 : p.source_cl, manifest_sha256: 'b'.repeat(64) };
  const first = { ...rev, id: rev.id - 2, rev_number: 1, manifest_sha256: 'a'.repeat(64) };
  const diff = { status: 'DIFF_OK', logical_path: 'Reward.cs', additions: 1, deletions: 1,
    hunks: [{ lines: [{ kind: 'delete', old_line: 19, content: 'Grant();' },
      { kind: 'add', new_line: 21, content: 'if (!granted) Grant();' }] }] };
  switch (action) {
    case 'revisions': return { revisions: [previous, rev] };
    case 'revisions/2/files':
    case 'revisions/3/files': {
      const version = action.includes('/2/') ? previous : rev;
      const files = ['Reward.cs', 'icon.png', 'hidden/secret.cs'].map((logical_path, i) => ({
        logical_path, id: version.id * 10 + i, revision_id: version.id, sort_order: i,
        p4_type: i === 1 ? 'binary' : 'text', action: 'edit', materialization_supported: true,
        ...(i === 2 ? { path_denied: true } : {}) }));
      return url.searchParams.has('cursor') ? { revision: version, total_count: 3, files: files.slice(1) }
        : { revision: version, total_count: 3, files: files.slice(0, 1), next_cursor: 0 };
    }
    case `revisions/3/files/${rev.id * 10}/diff`: return diff;
    case `revisions/3/files/${rev.id * 10 + 1}/diff`: return { logical_path: 'icon.png', status: 'BINARY_SUMMARY' };
    case 'interdiff': return { ...diff, mode: 'direct', from_rev: 2, to_rev: 3, base_changed: true };
    case '': return { pull_request: p, head_revision: rev, revisions: [first, previous, rev] };
    case 'mergeability': return { pr_id: p.id, head_revision_id: rev.id, head_manifest_sha256: rev.manifest_sha256,
      mergeable: false, required_min_approvals: 2, valid_approvers: ['kai'], active_vetoes: [], unresolved_thread_count: 1,
      outdated_unresolved_count: 1, blockers: [{ code: 'CHECK', message: '必需检查未通过' }, { message: '还需 1 人批准' }] };
    case 'revisions/3/check-runs': return { ...ref, rev_number: 3, check_runs: [{ ...ref, id: 901, manifest_sha256: rev.manifest_sha256,
      check_name: 'inventory-tests', attempt_number: 2, status: 'completed', conclusion: 'failure', output_summary_md: 'ReconnectTest: expected 1, got 2' }] };
    case 'revisions/3/annotations': return { ...ref, annotations: [{ ...ref, check_run_id: 901, logical_path: 'Tests/Reward.cs', start_line: 42,
      annotation_level: 'failure', message: '断言失败' }] };
    case 'reviews': return { reviews: [{ ...ref, reviewer_user: 'kai', is_published: true, state: 'approved' }] };
    case 'threads': return { threads: [{ pr_id: p.id, id: 36, version: 4, is_published: true, is_outdated: true, is_resolved: false,
      anchor_revision_id: rev.id - 1, anchor_logical_path: 'Reward.cs', anchor_start_line: 19, anchor_side: 'RIGHT', current_revision_id: rev.id,
      comments: [{ id: 101, version: 1, thread_id: 36, pr_id: p.id, author_user: 'mei', is_published: true, body_markdown: '超时重试时会重复提交吗？' }, { is_published: false, body_markdown: 'private-pending' }] }] };
  }
}

// Bind exclusively to loopback. Generate a fresh fake session so an isolated Pi never needs the user's profile.
export async function fixture(override, post) {
  const calls = [], token = randomUUID();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    calls.push({ method: req.method, path: req.url, etag: req.headers['if-none-match'] });
    if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end();
    if (['POST', 'PATCH', 'DELETE', 'PUT'].includes(req.method) && post) {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      return post(url.pathname, raw ? JSON.parse(raw) : undefined, res, req.method);
    }
    if (req.method !== 'GET') return res.writeHead(405).end();
    const data = respond(url);
    const custom = override?.({ url, data, calls, res, token });
    if (res.writableEnded) return;
    if (url.pathname.endsWith('/review-inbox')) res.setHeader('ETag', 'W/"demo"');
    const value = custom ?? data;
    res.writeHead(value ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(value || {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const dir = await mkdtemp(join(tmpdir(), 'pi-p4pr-fixture-'));
  const session = join(dir, 'session.json');
  await writeFile(session, JSON.stringify({ server_url: origin, p4_user: 'lin', token }), { mode: 0o600 });
  return { origin, dir, session, calls, async close() {
    server.close(); server.closeAllConnections();
    await rm(dir, { recursive: true, force: true });
  } };
}
