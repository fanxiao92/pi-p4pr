import { fixture, respond } from './fixture.mjs';

// Simulate exactly one published discussion. No non-loopback address or real session is accepted.
export async function discussionFixture() {
  const thread = respond(new URL('http://127.0.0.1/api/v1/prs/85/threads')).threads[0];
  const state = { thread, writes: 0, allow: true, reviews: [], group: 'Inventory' };
  const f = await fixture(({ url, data, res }) => {
    if (url.pathname.endsWith('/auth/me')) return { ...data, p4_user: state.account ?? data.p4_user, user: { is_bot: false, is_active: true },
      scopes: state.allow ? ['pr:read', 'review:write'] : ['pr:read'],
      memberships: [{ stream_id: 8, stream_role: 'contributor', p4_user: 'lin' }] };
    if (url.pathname.endsWith('/prs/85/reviews')) {
      if (state.hideReviews) return res.writeHead(403).end();
      return { reviews: [...data.reviews, ...state.reviews] };
    }
    if (url.pathname.endsWith('/prs/85/mergeability')) return { ...data, pr_state: 'open', is_draft: false,
      required_owner_groups: state.group ? [{ group_name: state.group, eligible_owners: ['lin'], approved_by: [] }] : [],
      active_vetoes: [{ reviewer_user: 'lin', review_id: 15 }] };
    if (state.singleFile && url.pathname.endsWith('/prs/85/revisions/3/files')) {
      return { ...data, files: data.files.slice(0, 1), total_count: 1, next_cursor: undefined };
    }
    if (url.pathname.endsWith('/prs/85/threads')) {
      if (state.invisible) return res.writeHead(403).end();
      return { threads: [thread] };
    }
    if (url.pathname.endsWith('/prs/85') && state.newHead) return {
      pull_request: { ...data.pull_request, head_revision_id: 851 },
      head_revision: { ...data.head_revision, id: 851, rev_number: 4 } };
  }, (path, body, res) => {
    state.writes++;
    if (path === '/api/v1/prs/85/reviews' && state.allow) {
      state.payload = body;
      if (state.reject || body.revision_id !== 850 || (body.state === 'approved' && body.quick_approval?.groups[0] !== state.group)) {
        return res.writeHead(409).end();
      }
      const review = { id: 300 + state.writes, pr_id: 85, reviewer_user: 'lin', revision_id: body.revision_id,
        manifest_sha256: '85'.repeat(32), state: body.state, version: 1, is_published: true, body_markdown: body.body_markdown };
      state.reviews.push(review);
      if (state.hideAfter) state.hideReviews = true;
      if (state.duplicate) state.reviews.push({ ...review, id: 908 });
      if (state.drop) return res.destroy();
      return res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ review }));
    }
    if (!state.allow || !/^\/api\/v1\/threads\/36\/(comments|resolve|unresolve)$/.test(path)) return res.writeHead(403).end();
    if (state.reject) return res.writeHead(503).end();
    let data;
    if (path.endsWith('/comments')) {
      if (body.pending !== false || !body.body_markdown) return res.writeHead(400).end();
      const comment = { id: 101 + state.writes, thread_id: 36, pr_id: 85, is_published: true, author_user: 'lin',
        body_markdown: body.body_markdown, version: 1 };
      thread.comments.push(comment);
      if (state.duplicate) thread.comments.push({ ...comment, id: 987 });
      data = { comment };
    } else {
      thread.is_resolved = path.endsWith('/resolve');
      thread.resolved_by_user = thread.is_resolved ? 'lin' : undefined;
      thread.version++;
      data = { thread };
    }
    if (state.hideAfter) state.invisible = true;
    if (state.drop) return res.destroy();
    res.writeHead(data.comment ? 201 : 200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  });
  return { ...f, state, env: { PI_P4PR_SESSION_FILES: f.session, PI_P4PR_THREAD_WRITES: '1', PI_P4PR_VERDICT_WRITES: '1', PI_P4PR_STATE_DIR: f.dir } };
}
