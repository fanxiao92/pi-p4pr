import { clean, Problem } from './api.js';
import { hash, Journal } from './journal.js';
import { verdicts, verdictSnapshot, verdictEvidence } from './verdict.js';

export const actions = Object.freeze({ reply: '公开回复', resolve: '解决讨论', unresolve: '重新打开讨论' });
const fingerprint = value => hash(JSON.stringify(value));
const stale = '身份、版本或讨论已变化，未发送。请刷新后重新核对。';
const timeout = 60000;
const positive = n => Number.isSafeInteger(n) && n > 0;

function requireTui(ctx, signal) {
  if (ctx.mode !== 'tui' || ctx.hasUI !== true || !ctx.ui?.confirm || signal?.aborted) {
    throw new Problem('仅允许在本地 Pi 交互终端逐次确认评审操作。');
  }
}

function validate(p, input) {
  const { action, threadId, revisionId, body } = input;
  if (!Object.hasOwn(actions, action) || !positive(threadId) || !positive(revisionId)) throw new Problem('请指定讨论 ID、当前 Revision ID 和单一操作。');
  if (p.revisionId !== revisionId || !['open', 'draft'].includes(p.state) || p.warnings.length || !/^[a-f0-9]{64}$/i.test(p.digest)) {
    throw new Problem('目标已换版、不是活动 PR 或详情不完整，请刷新。');
  }
  if (action === 'reply') {
    if (typeof body !== 'string' || !body.trim() || body.length > 4000 || body !== body.trim()
      || body.split('\n').some(line => clean(line, 4000) !== line) || /[\u200b-\u200f\ufeff]|```\s*suggestion/i.test(body)) {
      throw new Problem('只支持无首尾空白的普通回复（1～4000 字），不得含凭据、控制字符或替换建议块。');
    }
  } else if (body !== undefined) throw new Problem('解决或重开不能附带回复。');
  const t = p.discussions?.find(item => item.id === threadId);
  if (!t || !positive(t.version)) throw new Problem('没有可核实的已发布讨论。');
  if (action !== 'reply' && t.resolved === (action === 'resolve')) throw new Problem('已经处于目标状态，无需重复操作。');
  return t;
}

async function snapshot(client, key, p, t, input) {
  await client.verifyForReview(key, p.streamId);
  const thread = await client.publishedThread(p.id, t.id);
  const current = await client.head(p);
  if (current.revisionId !== p.revisionId || current.digest !== p.digest || current.state !== p.state || current.rev !== p.rev
    || current.title !== p.title || thread.version !== t.version || thread.resolved !== t.resolved || thread.outdated !== t.outdated
    || thread.comments.at(-1).id !== t.lastId || thread.comments.at(-1).version !== t.lastVersion) throw new Problem(stale);
  const bodyHash = hash(input.body ?? '');
  if (input.action === 'reply' && thread.comments.some(c => c.author === client.user && c.hash === bodyHash)) {
    throw new Problem('该讨论中已有本人相同的公开回复，已停止，避免重复发送。');
  }
  const op = { streamId: p.streamId, prId: p.id, revisionId: p.revisionId, rev: p.rev, manifest: p.digest,
    threadId: t.id, version: thread.version, action: input.action, bodyHash, lastId: thread.comments.at(-1).id,
    priorHash: fingerprint(thread.comments) };
  return { ...op, fingerprint: fingerprint([op, thread, p.title, p.state]) };
}

function preview(client, p, t, input) {
  const reason = {
    reply: '将立即公开这条回复，不改变解决状态。机器人讨论可能重新触发检查。',
    resolve: '这会将讨论标记为已解决，可能重新触发检查或自动入队、合入。不会发送回复。',
    unresolve: '这会重新打开讨论并清除原解决人和时间，可能阻塞合入。不会发送回复。',
  }[input.action];
  return [client.identity, `Stream ${p.streamId} · PR #${p.number} (id:${p.id}) · R${p.rev} (ID ${p.revisionId})`,
    `T${t.id} · v${t.version} · ${t.resolved ? '已解决' : '未解决'}${t.outdated ? ' · 已过期（原位置）' : ''}`,
    `${t.side} ${t.at}:${t.line} · 最近公开评论 ID ${t.lastId}`, `上条摘要（远端文本）：${t.last}`, '',
    `本次操作：${actions[input.action]}`, reason, '不自动撤销。服务器没有条件写入，最后一次核对后仍可能发生并发变化。',
    ...(input.body ? ['', '── 将公开的完整正文 ──', ...input.body.split('\n'), '── 正文结束 ──'] : [])];
}

// No server operation ID exists for thread replies. Only count an exact, unique addition to the previous history.
async function evidence(client, op) {
  const t = await client.publishedThread(op.prId, op.threadId);
  if (op.action === 'reply') {
    const matches = t.comments.filter(c => c.author === client.user && c.hash === op.bodyHash && !c.edited && c.version === 1);
    const hit = matches[0];
    if (matches.length !== 1 || hit.id <= op.lastId || (op.receipt && hit.id !== op.receipt)) return;
    if (!op.receipt && (hit !== t.comments.at(-1) || fingerprint(t.comments.slice(0, -1)) !== op.priorHash)) return;
    return { objectId: hit.id, evidence: op.receipt ? '回执与已发布评论一致' : '唯一新增公开回复与原讨论、作者和正文摘要一致' };
  }
  if (t.version !== op.version + 1 || t.resolved !== (op.action === 'resolve')) return;
  if (t.resolved ? t.resolvedBy !== client.user : !op.receipt) return;
  return { objectId: t.id, evidence: `讨论状态和版本 v${t.version} 已核实` };
}

export async function reconcile(client, journal, record) {
  if (record.state !== 'unknown') return record;
  try {
    const proof = Object.hasOwn(verdicts, record.action) ? await verdictEvidence(client, record) : await evidence(client, record);
    if (proof) {
      journal.complete(record.id, proof.objectId, proof.evidence);
      return { ...record, state: 'done', receipt: proof.objectId, evidence: proof.evidence };
    }
    return { ...record, reason: '没有唯一匹配的公开证据。' };
  } catch (error) {
    return { ...record, reason: error instanceof Problem ? error.message : '回查未完成。' };
  }
}

// Only re-read records belonging to the verified account. Never replay a request during recovery.
export async function recover(client, env) {
  const journal = new Journal(client, env);
  const rows = journal.list(), results = [];
  for (const row of rows) {
    if (!client.sessionKey) throw new Problem('身份失效，已停止核对。');
    results.push(await reconcile(client, journal, row));
  }
  return results;
}

export function discuss(ctx, client, p, input, options) {
  return execute(ctx, client, p, input, options, false);
}

export function decide(ctx, client, p, input, options) {
  return execute(ctx, client, p, input, options, true);
}

async function execute(ctx, client, p, input, { show, signal, env, book } = {}, verdict) {
  requireTui(ctx, signal);
  if (typeof show !== 'function' || !client.sessionKey || p.identity !== client.identity) throw new Problem('无法核实本地预览与身份。');
  const key = client.sessionKey;
  const request = Object.freeze({ ...input });
  const t = verdict ? null : validate(p, request);
  const journal = new Journal(client, env);
  if (journal.list().some(r => r.prId === p.id && r.threadId === (t?.id ?? null) && r.state === 'unknown')) {
    throw new Problem('该目标有结果未知的操作。请先从「未完成操作」核对，不能重发。');
  }
  const inspect = async () => verdict ? verdictSnapshot(client, key, p, request, book)
    : { op: await snapshot(client, key, p, t, request), lines: preview(client, p, t, request) };
  const { op, lines, conditions } = await inspect();
  const label = verdict ? verdicts[op.action] : actions[op.action];
  const cancelled = { state: 'cancelled', message: '已取消，未发送。' };
  if (await show(lines) !== true) return cancelled;
  requireTui(ctx, signal);
  const started = Date.now();
  const target = `PR id:${p.id} · R${p.rev}${t ? ` · T${t.id}` : ''}`;
  const approved = await ctx.ui.confirm(`${label}？`, `${client.identity}\n${target}，仅执行刚才预览的这一步。`, { timeout });
  if (approved !== true) return cancelled;
  requireTui(ctx, signal);
  if (Date.now() - started >= timeout) return cancelled;
  const id = journal.prepare(op);
  const again = await inspect();
  if (again.op.fingerprint !== op.fingerprint || Date.now() - started >= timeout) throw new Problem(stale);
  requireTui(ctx, signal);
  journal.claim(id);
  let receipt;
  try {
    receipt = verdict ? await client.submitVerdict(op, request.body, conditions) : await client.submitDiscussion(op, request.body);
  } catch {
    // Transport errors, including a lost response, are never proof that the POST did not commit.
  }
  if (receipt) journal.receipt(id, receipt);
  const result = await reconcile(client, journal, { ...op, id, state: 'unknown', receipt });
  if (result.state !== 'done') throw new Problem(`结果未知，禁止重发。${result.reason} 请在「未完成操作」核对。`);
  return { state: 'done', message: `${label}：${result.evidence}（ID ${result.receipt}）。` };
}
