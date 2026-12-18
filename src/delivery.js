import { Problem } from './api.js';
import { previewCL, inventory, proposal, sourceLinks, sources } from './author.js';
import { authorize, cancelled, ensure, fingerprint, interactive, Ledger, perform } from './operations.js';

const sameHead = (a, b) => a.id === b.id && a.revisionId === b.revisionId && a.digest === b.digest && a.state === b.state && a.cl === b.cl;
const canUpdate = p => ['open', 'draft'].includes(p.state);
const target = p => ({ prId: p.id, rev: p.rev, revisionId: p.revisionId, manifest: p.digest, version: p.version, textHash: p.textHash });

export async function authorEvidence(client, op, work) {
  if (['shelve','replace'].includes(op.action)) {
    if (!work || fingerprint(work.identity) !== op.workspace) return;
    const s = await work.inspect(op.cl);
    await s.seal();
    if (s.shelf.length && inventory(s.shelf) === op.content) return { receipt: op.cl, evidence: `已核实 CL ${op.cl} 搁置；此步不证明 PR 已创建或更新。` };
    return;
  }
  if (op.action === 'promote') {
    const p = await client.authorState({ id: op.prId, streamId: op.streamId });
    if (p.state === 'open' && p.revisionId === op.revisionId && op.manifest === p.digest && p.textHash === op.textHash && p.cl === op.cl) {
      return { receipt: p.id, evidence: `已核实正式 PR id:${p.id} · R${p.rev}，未修改文案。` };
    }
    return;
  }
  const match = await client.findIntent(op);
  if (!match || match.rev !== (op.rev || 0) + 1) return;
  const { head, revisionId, rev, digest } = match;
  if (inventory(await client.filesAt(head, match, true)) !== op.content) return;
  const now = await client.authorState(head);
  const current = now.revisionId === revisionId;
  if (current && (now.digest !== digest || now.cl !== op.cl || now.textHash !== op.textHash || now.state !== (op.draft ? 'draft' : 'open'))) return;
  if (!current && now.rev <= rev) return;
  const note = current ? `${op.draft ? '草稿' : '正式'} · 头版 R${rev}` : `历史 R${rev} 已生效；当前 R${now.rev}，不代表当前内容或状态`;
  return { receipt: head.id, prId: head.id, revisionId, rev, manifest: digest,
    evidence: `PR id:${head.id} · ${note} · 源 CL ${op.cl} · ${head.url}` };
}

async function unlocked(client, ref) {
  const p = await client.authorState(ref);
  ensure(sameHead(p, ref) && canUpdate(p) && !(await client.queueJobs(p, true)).length, '目标已变化、已关闭、已合入或仍有活动队列任务。');
  return p;
}

export async function promote(ctx, client, ref, { signal, show, env }) {
  const key = client.sessionKey;
  const approval = await authorize(ctx, signal, show, async () => {
    await client.verifyWrite(key, ref.streamId, 'author');
    const p = await unlocked(client, ref);
    ensure(ref.identity === client.identity && p.state === 'draft', '仅本人当前草稿可转正式。');
    const op = { ...target(p), streamId: p.streamId, action: 'promote', cl: p.cl };
    return { op: { ...op, fingerprint: fingerprint(op) }, lines: [client.identity,
      `草稿转正式 · Stream ${p.streamId} · PR id:${p.id} · R${p.rev}`, p.title, p.digest,
      '不更新版本或文案。可能立即触发检查、自动入队或合入。服务端不支持按预期版本进行条件写入。'] };
  });
  if (!approval) return cancelled;
  return perform(new Ledger(client, env), approval.op, op => client.sendAuthor(op), op => authorEvidence(client, op));
}

export async function deliver(ctx, client, work, preview, draft, { signal, show, env, mode = 'open', select }) {
  interactive(ctx, signal);
  const key = client.sessionKey, ledger = new Ledger(client, env);
  const { cl, source, snapshotId, contentId } = preview;
  const text = proposal(preview, { ...draft, snapshotId });
  const links = () => sourceLinks(work, cl, async () => client);
  const initial = await links();
  const { streamId } = initial;
  ensure(initial.status !== 'partial', '历史查询未覆盖全部 PR，停止提审。');
  const candidates = initial.items.filter(canUpdate);
  let ref = candidates[0];
  if (candidates.length > 1) {
    const names = candidates.map(p => `${p.streamId}#${p.number} · id:${p.id} · ${p.state} · R${p.rev} · CL ${p.cl} · ${p.title}`);
    ref = candidates[names.indexOf(await select?.('选择要更新的已有 PR，不新建', names))];
    if (!ref) return cancelled;
  }
  const records = ledger.list(true).filter(r => r.streamId === streamId && r.cl === cl);
  ensure(!records.some(r => r.state === 'unknown' || (['create','push'].includes(r.action) && !initial.items.some(p => p.id === r.prId))),
    '另有未完成或未能核实的历史关联。请先打开 /p4pr U。');
  const replace = source === 'local' && preview.state === 'different';
  const first = preview.state === 'unshelved';
  const recheck = async () => {
    await client.verifyWrite(key, streamId, 'author');
    const current = await links();
    ensure(current.status === initial.status && current.streamId === streamId && fingerprint(current.items) === fingerprint(initial.items),
      '关联 PR、身份或头版已变化。');
    return ref && await unlocked(client, ref);
  };
  const inspect = async () => {
    const p = await recheck();
    ensure(!first || work.canShelve, '未启用首次搁置。请先在 P4V 核实并搁置，再重新预览。');
    ensure(!replace || work.replaceIfUnchanged, '当前 P4 无法条件覆盖原代次；仅预览，请在 P4V 单独核对并重新搁置。');
    const current = await previewCL(work, cl, { source });
    ensure(current.snapshotId === snapshotId && current.contentId === contentId, '提审范围发生变化，请重新拟稿。');
    if (p && inventory(await client.filesAt(p, p, true)) === contentId) {
      return { skip: true, state: 'unchanged', message: `无新增变更 · PR id:${p.id} R${p.rev} · ${p.url}` };
    }
    const action = replace ? 'replace' : p ? 'push' : 'create';
    const op = { action, streamId, cl, workspace: fingerprint(work.identity), content: contentId,
      ...(p ? target(p) : { textHash: fingerprint([text.title, text.body]) }), draft: p ? p.state === 'draft' : mode === 'draft' };
    const label = replace ? '仅覆盖搁置，不建单' : p ? `更新 PR id:${p.id} R${p.rev} → R${p.rev + 1}，保留${op.draft ? '草稿' : '正式'}状态与原文案`
      : `新建${op.draft ? '草稿' : '正式 PR'}`;
    const lines = [client.identity, `${label} · CL ${cl} · ${sources[source]}`, `Stream ${streamId} · ${work.identity.stream} · ${work.identity.client} @ ${work.identity.server}`,
      ...initial.items.map(x => `关联 id:${x.id} · ${x.state} · R${x.rev} · 当前 CL ${x.cl}`),
      ...(p ? [p.title, p.digest] : []), current.scope, ...current.files.map(f => `${f.action} ${f.path} #${f.base} ${f.type}${f.reason ? ` · ${f.reason}` : ''}`),
      `内容指纹 ${contentId}`, ...(p || replace ? [] : [`标题：${text.title}`, ...text.body.split('\n').map(s => `│ ${s}`)]),
      ...(replace ? ['会替换原搁置，旧内容可能无法恢复。之后必须重新核对并另行确认。'] : [first ? '首次搁置 → 核对实际内容 → ' + label : `复用原搁置 → ${label}`,
        '其他客户端并发操作无法原子排除。正式版本可能触发检查、自动入队及合入。不会清理 CL。'])];
    return { op: { ...op, fingerprint: fingerprint(op) }, lines };
  };
  const approval = await authorize(ctx, signal, show, inspect);
  if (!approval || approval.skip) return approval || cancelled;
  const { op, until } = approval;
  if (!ref && initial.items.length && !replace) {
    if (await ctx.ui.confirm('曾经关联过已关闭或合入的 PR，仍新建？', `CL ${cl} · 不更新历史 PR。`, { timeout: 30000 }) !== true) return cancelled;
    const again = await inspect();
    ensure(again.op?.fingerprint === op.fingerprint && Date.now() < until, '历史关联已变化或确认超时。');
  }
  interactive(ctx, signal);
  if (first || replace) {
    const step = { ...op, action: replace ? 'replace' : 'shelve', fingerprint: fingerprint([op.workspace, cl, snapshotId, 'shelf']) };
    const result = await perform(ledger, step, async () => {
      if (first) await work.firstShelf(cl, preview.files.map(f => f.path));
      else await work.replaceIfUnchanged(cl, snapshotId);
      return cl;
    }, r => authorEvidence(client, r, work));
    if (replace) return { ...result, message: `${result.message} 请重新选择版本后另行提审。` };
    try {
      const again = await recheck();
      ensure(!again || again.version === op.version && again.textHash === op.textHash, '目标已变化。');
      const actual = await previewCL(work, cl, { source: 'shelf' });
      ensure(actual.state === 'same' && actual.contentId === contentId && actual.description === preview.description && Date.now() < until, '搁置或范围已变化。');
    } catch { throw new Problem('已核实首次搁置，但后续核对未通过，未发送 PR。请重新预览。'); }
  }
  interactive(ctx, signal);
  try { return await perform(ledger, op, r => client.sendAuthor(r, text), r => authorEvidence(client, r)); }
  catch (e) { if (first) throw new Problem('已搁置，提审结果待核实。请打开 /p4pr U，勿重发。'); throw e; }
}
