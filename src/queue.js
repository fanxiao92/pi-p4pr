import { Ledger, ensure, fingerprint, authorize, perform, cancelled } from './operations.js';

const active = ['QUEUED', 'PREPARING', 'RESOLVING', 'VERIFYING', 'SUBMITTING', 'FINALIZING', 'CLEANING_UP'];
const ended = ['FAILED', 'CANCELLED', 'MERGED'];
const fits = (job, p) => job.revisionId === p.revisionId && (!job.digest || job.digest === p.digest);
const same = (a, b) => a.revisionId === b.revisionId && a.digest === b.digest && a.state === b.state && a.cl === b.cl
  && JSON.stringify(a.merge) === JSON.stringify(b.merge);

export async function queueStatus(client, p) {
  const history = await client.queueJobs(p);
  const running = history.filter(j => active.includes(j.state));
  ensure(history.every(j => [...active, ...ended].includes(j.state)) && running.length <= 1, '任务状态不明确，请在服务端核对。');
  const merged = history.filter(j => j.state === 'MERGED');
  const latest = running[0] || merged[0] || history.sort((a, b) => b.id - a.id)[0];
  const job = latest && await client.job(p, latest.id);
  ensure(!job || job.state === latest.state && job.revisionId === latest.revisionId && job.submitted === latest.submitted
    && (!latest.digest || latest.digest === job.digest), '队列读取期间状态有变化，请刷新。');
  const after = await client.head(p);
  ensure(same(after, p), '查询期间头版或合入状态变化，请刷新。');
  const high = Math.max(0, ...history.map(j => j.id));
  const result = { job, high, verified: false, active: !!running.length };
  if (merged.length || p.state === 'merged') {
    const m = p.merge;
    if (!running.length && merged.length === 1 && p.state === 'merged' && m && m.revisionId === p.revisionId
        && /^[a-f0-9]{64}$/i.test(p.digest) && m.digest === p.digest && fits(job, p) && job.submitted && job.submitted === m.cl) {
      return { ...result, verified: true, message: `已核实 R${p.rev} 合入 CL ${m.cl} · 任务 ${job.id}` };
    }
    return { ...result, conflict: true, message: '合入证据不足或冲突，目标版本尚未核实。' };
  }
  if (!job) return { ...result, message: '未见任务，不代表已执行或未执行。' };
  const name = { QUEUED: '排队中', CANCELLED: '已取消', FAILED: '失败' }[job.state] || '执行中';
  return { ...result, message: `任务 ${job.id} · ${name} ${job.state} · Revision ID ${job.revisionId}${fits(job, p) ? '' : '（非当前版）'} ${job.failure}`.trim() };
}

export async function queueEvidence(client, op) {
  const p = { id: op.prId, streamId: op.streamId, revisionId: op.revisionId, digest: op.manifest };
  const leaving = op.action === 'dequeue';
  const match = j => fits(j, p) && (leaving ? j.id === op.jobId && j.state === 'CANCELLED'
    : j.user === client.user && j.id > op.high && [...active, ...ended].includes(j.state));
  let number = op.receipt || op.jobId;
  if (!number) {
    const found = (await client.queueJobs(p)).filter(match);
    if (found.length !== 1) return;
    number = found[0].id;
  }
  const job = await client.job(p, number);
  if (!match(job)) return;
  const current = await client.head(p);
  const suffix = current.revisionId !== p.revisionId ? '；头版已变化，未对新版操作' : '';
  return { receipt: job.id, evidence: `任务 ${job.id} ${leaving ? '已取消' : `已受理 · ${job.state}，不代表已合入`}${suffix}` };
}

export async function changeQueue(ctx, client, target, action, options) {
  const { signal, show, env } = options;
  const key = client.sessionKey;
  const leaving = action === 'dequeue';
  ensure(leaving || action === 'enqueue', '请明确选择入队或出队。');
  const approval = await authorize(ctx, signal, show, async () => {
    await client.verifyWrite(key, target.streamId, 'queue');
    const p = await client.detail(target);
    ensure(target.identity === client.identity && same(p, target) && p.state === 'open' && !p.warnings.length, '身份或头版变化、草稿或信息不全。');
    const q = await queueStatus(client, p);
    ensure(!q.conflict && q.active === !!p.jobs.length && (!q.active || p.jobs.length === 1 && p.jobs[0].id === q.job.id
      && p.jobs[0].state === q.job.state && fits(p.jobs[0], p) && fits(q.job, p)), '任务不一致或指向其他版本，不能操作。');
    if (!leaving && q.active) return { skip: true, state: 'existing', message: `已有活动${q.message}，不重复入队。` };
    if (leaving) ensure(q.job?.state === 'QUEUED', '仅排队中允许出队。');
    else ensure(p.mergeable === true && !p.blockers.length && !p.vetoes?.length, '仍有合入阻塞或条件不明。');
    const op = { action, streamId: p.streamId, prId: p.id, revisionId: p.revisionId, manifest: p.digest, rev: p.rev,
      high: q.high, jobId: leaving ? q.job.id : undefined };
    const lines = [client.identity, `Stream ${p.streamId} · PR id:${p.id} · R${p.rev} (${p.revisionId})`, p.title, p.digest,
      q.message, ...p.blockers, leaving ? `取消排队任务 ${op.jobId}；开始执行后无法撤销。` : '入队后满足条件将由服务器自动合入，开始执行后可能无法撤销。',
      '服务端也可能自动入队。请求无法原子锁定头版或任务；其他客户端并发修改有风险。不清理 P4。'];
    return { p, op: { ...op, fingerprint: fingerprint(op) }, lines };
  });
  if (!approval || approval.skip) return approval || cancelled;
  return perform(new Ledger(client, env), approval.op, () => client.changeQueue(approval.p, action), op => queueEvidence(client, op));
}
