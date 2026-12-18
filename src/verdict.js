import { clean, Problem } from './api.js';
import { review } from './review.js';
import { hash } from './journal.js';

export const verdicts = Object.freeze({ approved: '批准当前版', changes_requested: '要求修改' });
const digest = value => hash(JSON.stringify(value));

function summary(r) {
  if (!Number.isSafeInteger(r.id) || r.id < 1 || !Number.isSafeInteger(r.revision_id) || r.revision_id < 1
      || typeof r.body_markdown !== 'string' || typeof r.state !== 'string' || r.state !== clean(r.state)) {
    throw new Problem('本人评审记录不完整，请先核对。');
  }
  return { id: r.id, state: r.state, revisionId: r.revision_id, published: r.is_published === true,
    bodyHash: hash(r.body_markdown), manifest: r.manifest_sha256, version: r.version, edited: !!r.edited_at };
}

export async function verdictSnapshot(client, key, p, request, book) {
  const { action, revisionId, body } = request;
  const approve = action === 'approved';
  if (!Object.hasOwn(verdicts, action) || revisionId !== p.revisionId || p.state !== 'open' || p.warnings.length
      || !/^[a-f0-9]{64}$/i.test(p.digest) || !p.author || p.author === client.user) {
    throw new Problem('不允许对本人 PR、非活动正式 PR 或版本信息不完整的目标表态。');
  }
  if (typeof body !== 'string' || (!approve && !body.trim()) || body !== body.trim() || body.length > 4000
      || body.split('\n').some(line => clean(line, 4000) !== line) || /[\u200b-\u200f\ufeff]/.test(body)) {
    throw new Problem('请提供普通评审正文，要求修改时必须说明具体依据。');
  }
  await client.verifyForReview(key, p.streamId, true);
  const listing = await review(client, p, { revisionId });
  const { coverage: c, files } = book.describe(client, listing);
  if (!listing.total || (approve && (c.unreviewed || c.partial || c.reviewed !== listing.total))) {
    throw new Problem('存在未审、受限或不完整的差异，不能批准。请先在基线差异中核实并标记审查范围。');
  }
  if (!approve && !c.partial && !c.reviewed) throw new Problem('请先核实具体变更，并在差异中按 M 标记审查范围。');
  const mine = (await client.ownReviews(p)).map(summary);
  if (mine.some(r => !r.published || r.state === 'pending')) throw new Problem('已有服务端评审草稿，先人工核对；本次不会发布它。');
  if (mine.some(r => r.revisionId === revisionId && r.state === action)) throw new Problem('本版已存在相同表态，停止重复提交。');
  const conditions = approve ? await client.approvalConditions(p) : undefined;
  const head = await client.head(p);
  if (head.revisionId !== revisionId || head.digest !== p.digest || head.state !== 'open' || head.author !== p.author
      || head.title !== p.title) throw new Problem('目标已变化。');
  const op = { prId: p.id, streamId: p.streamId, rev: p.rev, revisionId, manifest: p.digest, action,
    bodyHash: hash(body), lastId: mine.at(-1)?.id ?? 0, priorHash: digest(mine) };
  op.fingerprint = digest([op, files, c, conditions]);
  const last = mine.filter(r => ['approved', 'changes_requested', 'dismissed'].includes(r.state)).at(-1);
  const lines = [client.identity, `Stream ${p.streamId} · #${p.number} · PR id:${p.id} · R${p.rev} (ID ${revisionId})`,
    `${p.title} · 作者 ${p.author}`, `本版基线差异：已审 ${c.reviewed}，部分 ${c.partial}，未审 ${c.unreviewed}（含受限 ${c.restricted}）`,
    last ? `上次表态：${last.state} · Revision ID ${last.revisionId}` : '未见本人既有表态。',
    `独立操作：${verdicts[action]} · 不提交拟稿或解决讨论。`,
    ...(approve ? [`负责人组：${conditions.groups.join('、')}`, `涉及本人已有否决 ID：${conditions.veto_ids.join('、') || '无'}`,
      '批准可能解除原否决，触发自动入队或合入。'] : ['要求修改可能跨版本阻塞合入；服务端不支持条件提交，最后核对后仍可能换版。']),
    '', '── 公开正文 ──', ...(body ? body.split('\n') : ['（空）']), '── 正文结束 ──'];
  return { op, lines, conditions };
}

export async function verdictEvidence(client, op) {
  const mine = (await client.ownReviews({ id: op.prId })).map(summary);
  const hits = mine.filter(r => r.published && !r.edited && r.id > op.lastId && r.state === op.action
    && r.revisionId === op.revisionId && r.manifest === op.manifest && r.bodyHash === op.bodyHash);
  if (hits.length !== 1 || (op.receipt && hits[0].id !== op.receipt)) return;
  if (!op.receipt && (hits[0] !== mine.at(-1) || digest(mine.slice(0, -1)) !== op.priorHash)) return;
  return { objectId: hits[0].id, evidence: `已核实本人 R${op.rev} 评审记录，不代表当前可合入` };
}
