import { clean, Problem } from './api.js';
import { review } from './review.js';

const positive = n => Number.isSafeInteger(n) && n > 0;
const incomplete = '服务端草稿的归属、内容或定位不完整，请在原客户端核对。';
function requireEvidence(value) {
  if (!value) throw new Problem(incomplete);
}
function bodyLines(body) {
  requireEvidence(typeof body === 'string' && body.trim());
  return body.replaceAll('\r\n', '\n').split('\n').map(line => {
    requireEvidence(clean(line, line.length) === line);
    return `  │ ${line}`;
  });
}

// This API filters draft threads/comments by path and exposes no unfiltered count or conditional-submit token.
// Deliberately provide an inspection view, not a publish action or a writable pending review.
export async function pendingPreview(client, ref, book, capture) {
  const p = await review(client, ref);
  const visible = new Set(p.files.map(f => f.path));
  const selected = book.describe(client, p).notes.filter(d => d.selected);
  const remote = await client.pending(p);
  const lines = [client.identity, `Stream ${p.streamId} · #${p.number} · id:${p.id} · R${p.rev} (ID ${p.revisionId})`,
    '只读核对 · 不暂存、不发布、不表态。', '', `本地已勾选 ${selected.length} 条（尚未发送）`];
  for (const note of selected) {
    lines.push(`本地 · ${note.path} ${note.side}:${note.line}`, ...bodyLines(note.body));
  }
  if (remote) {
    const { review: draft, threads, comments } = remote;
    lines.push('', `本人服务端草稿 #${draft.id} · 可见评论 ${comments.length} 条`);
    if (draft.body_markdown) lines.push('评审正文', ...bodyLines(draft.body_markdown));
    const anchors = new Map();
    for (const t of threads) {
      requireEvidence(positive(t.id) && !anchors.has(t.id) && t.pr_id === p.id && t.pending_review_id === draft.id
        && t.is_published === false && t.anchor_revision_id === p.revisionId && visible.has(t.anchor_logical_path)
        && ['LEFT', 'RIGHT'].includes(t.anchor_side) && positive(t.anchor_start_line) && t.anchor_end_line >= t.anchor_start_line
        && positive(t.anchor_end_line));
      anchors.set(t.id, `${t.anchor_logical_path} ${t.anchor_side}:${t.anchor_start_line}–${t.anchor_end_line}`);
    }
    const seen = new Set();
    for (const c of comments) {
      requireEvidence(c.pr_id === p.id && c.review_id === draft.id && c.author_user === client.user && c.is_published === false
        && positive(c.id) && !seen.has(c.id) && !c.deleted_at && positive(c.thread_id));
      seen.add(c.id);
      const at = anchors.get(c.thread_id);
      if (!at) requireEvidence(ref.discussions?.some(t => t.id === c.thread_id));
      lines.push(`服务端 #${c.id} · ${at || `回复已发布讨论 T${c.thread_id}`}`, ...bodyLines(c.body_markdown));
    }
    requireEvidence(threads.every(t => comments.some(c => c.thread_id === t.id)));
  } else lines.push('', '此次查询未见本人服务端草稿。');
  const again = await client.pending(p);
  const latest = await client.head(p);
  if (latest.revisionId !== p.revisionId || latest.digest !== p.digest || JSON.stringify(again) !== JSON.stringify(remote)) {
    throw new Problem('版本或草稿在核对期间变更，已放弃混合结果，未发送。');
  }
  capture?.({ p, selected, remote });
  lines.push('', `可见评论合计 ${selected.length + (remote?.comments.length || 0)} 条，未去重，不是最终发布数量。`,
    '服务端可能隐藏部分评论，且无法锁定提交内容。请在能核对整份草稿的客户端处理。');
  return lines;
}
