import { Journal } from './journal.js';
import { inventory, sourceLinks } from './author.js';
import { queueStatus } from './queue.js';
import { ensure, fingerprint, interactive, cancelled } from './operations.js';
import { Problem } from './api.js';

const unsupported = '仅预览：本机 P4 无法证明搁置代次和跨工具原子保护，未授权、未执行任何清理。';
const facts = files => files.map(({ path, action, type, base, sha }) => ({ path, action, type, base, sha }));
const label = { release: '解除打开，保留磁盘', have: '仅更新 have 到合入版本', shelf: '删除搁置，无法从该搁置恢复', empty: '删除空 CL' };
const keyOf = (p, client) => fingerprint([client.origin, client.user, p.id]);

export async function cleanupPlan(client, work, ref, { keep = true, sync = true, future = false } = {}) {
  const p = await client.head(ref);
  ensure(p.author === client.user && p.cl && p.cl === ref.cl && p.revisionId === ref.revisionId && p.digest === ref.digest
    && (!ref.identity || ref.identity === client.identity), '作者、站点、源 CL 或目标版本不符。');
  const links = await sourceLinks(work, p.cl, async () => client);
  ensure(links.status !== 'partial' && links.items.some(x => x.id === p.id && x.revisionId === p.revisionId && x.cl === p.cl), '无法验证源 CL 与目标 PR 的关联。');
  const s = await work.inspect(p.cl);
  const files = facts(s.local), shelf = facts(s.shelf);
  ensure(files.length && files.every(f => ['edit','add','delete'].includes(f.action)), '没有可解除的文件或包含移动、集成等不支持的操作。');
  const remote = await client.filesAt(p, p, true);
  const expected = new Map(remote.map(f => [f.path, f]));
  const problems = [];
  for (const f of [...files,...shelf]) {
    const other = expected.get(f.path);
    if (!other || inventory([f]) !== inventory([other])) problems.push(`${f.path}：新增、基线或内容不一致`);
  }
  ensure(!problems.length, [...new Set(problems)].join('；'));
  ensure(inventory(remote) === inventory(files) && (!shelf.length || inventory(shelf) === inventory(files)), '存在缺失路径，不能拆分清理。');
  const generation = work.guard && await work.guard.generation(p.cl);
  const binding = fingerprint([client.origin, client.user, p.streamId, p.id, p.revisionId, p.digest, p.cl,
    work.identity, inventory(files), !!shelf.length, generation, keep, sync]);
  let merged, submitted = [];
  if (future) ensure(['draft','open'].includes(p.state), '仅能为尚未合入的指定版本预授权。');
  else {
    const q = await queueStatus(client, p);
    ensure(q.verified && p.merge.cl !== p.cl, '未核实实际合入 CL、Revision 和任务。');
    merged = p.merge.cl;
    submitted = await work.submitted(merged);
    const map = new Map(submitted.map(x => [x.path, x]));
    ensure(map.size === files.length && submitted.length === files.length, '合入清单和源 CL 范围不符。');
    for (const f of files) {
      const m = map.get(f.path);
      ensure(m && m.action === f.action && m.type === f.type && Number.isSafeInteger(m.rev) && m.rev > 0 && m.sha === f.sha
        && (f.action !== 'delete' || m.rev === f.base + 1 && f.sha === null), `${f.path}：合入动作、内容或删除基线不一致。`);
      f.rev = m.rev;
    }
  }
  await s.seal();
  const after = await client.head(p);
  ensure(after.state === p.state && after.revisionId === p.revisionId && after.digest === p.digest && after.cl === p.cl
    && JSON.stringify(after.merge) === JSON.stringify(p.merge), '核对时 PR 发生变化。');
  const steps = ['release', ...(sync ? ['have'] : []), ...(!keep && shelf.length ? ['shelf'] : []), ...(!keep ? ['empty'] : [])];
  const enabled = !!(generation && work.guard?.conditionalStep && work.guard?.verify && work.guard?.isolated === true);
  const lines = [client.identity, `${future ? '一次性预授权' : '手动清理'} · PR id:${p.id} R${p.rev} (${p.revisionId})`, p.digest,
    `${work.identity.user} @ ${work.identity.server} · ${work.identity.client} · ${work.identity.stream}`, work.identity.root,
    `源 CL ${p.cl} · 合入 CL ${merged || '待核实'}`, ...files.map(f => `${f.action} ${f.path} #${f.base} → ${f.rev ? `#${f.rev}` : '待核实'}`),
    ...steps.map((x,i) => `${i+1}. ${label[x]}`), keep ? '保留搁置和源 CL。' : '删除不可恢复。',
    enabled ? '仅本次有效；任一差异或回读失败即停止，不回滚、不重试。' : unsupported];
  return { p, binding, generation, steps, files, merged, enabled, lines, future, keep, sync };
}

function progress(work, { p, merged }, env) {
  const db = new Journal({ origin: work.identity.serverId || work.identity.server, user: work.identity.client }, env);
  return fn => db.transact(`cleanup:${p.cl}:${merged}`, { format: 1, completed: [] }, fn);
}

// Only a clean stop between verified batches can be resumed, never a crash or an in-flight attempt.
async function manualProgress(work, plan, env) {
  if (!plan.enabled || plan.future) return plan;
  const s = progress(work, plan, env)(row => row);
  if (!s.attempt) return plan;
  ensure(s.paused && !s.sending && !s.finished && s.attempt === plan.binding && s.completed.length
    && s.order === fingerprint(plan.files) && await work.guard.verify(plan, s.completed), '此目标已尝试清理，不能重放。');
  plan.resume = s.completed;
  plan.lines.push(`已核实且不会重做：${s.completed.join('、')}。仅重新授权以下剩余批次：`);
  for (const step of plan.steps) {
    const width = step === 'empty' ? plan.files.length : 20;
    for (let start = 0; start < plan.files.length; start += width) {
      if (!plan.resume.includes(`${step}:${start}`)) plan.lines.push(`${label[step]} · 文件 ${start+1}–${Math.min(start+width,plan.files.length)}`);
    }
  }
  return plan;
}

// Only a generation-bound, conditional implementation can execute. Native CLI has no such capability.
async function execute(client, work, plan, valid, env) {
  ensure(!plan.future && plan.enabled && valid(), unsupported);
  const { p, files, steps, merged } = plan;
  const mark = progress(work, plan, env);
  mark(s => {
    ensure(plan.resume ? s.paused && !s.sending && !s.finished && s.attempt === plan.binding && s.order === fingerprint(files)
      && fingerprint(s.completed) === fingerprint(plan.resume) : !s.attempt, '此目标已尝试清理，不能重放。');
    s.attempt = plan.binding; s.order = fingerprint(files); s.started = Date.now(); delete s.paused;
  });
  const done = [...(plan.resume || [])];
  let pending;
  try {
    for (const step of steps) {
      const width = step === 'empty' ? files.length : 20;
      for (let start = 0; start < files.length; start += width) {
        const batch = files.slice(start, start + width);
        const id = `${step}:${start}`;
        if (done.includes(id)) continue;
        ensure(valid() && await work.guard.verify(plan, done), '预检失败。');
        const head = await client.head(p);
        ensure(head.digest === p.digest && head.revisionId === p.revisionId && head.cl === p.cl && head.state === 'merged'
          && head.merge.cl === merged && head.merge.revisionId === p.revisionId && head.merge.digest === p.digest && valid(), '授权或合入信息已变化。');
        mark(s => { s.sending = id; s.paths = batch.map(f => fingerprint(f.path)); });
        pending = id;
        let failed = false;
        try { await work.guard.conditionalStep(plan, step, batch, [...done]); } catch { failed = true; }
        ensure(await work.guard.verify(plan, [...done, id]), '回读不一致。');
        done.push(id); pending = undefined;
        mark(s => { s.completed = [...done]; delete s.sending; });
        ensure(!failed, '步骤返回异常，已回读后停止。');
      }
    }
    mark(s => { s.finished = true; });
    return { state: 'done', done, message: `清理已核实：${steps.map(s => label[s]).join('、')}。` };
  } catch {
    const batches = steps.reduce((n, step) => n + (step === 'empty' ? 1 : Math.ceil(files.length / 20)), 0);
    if (!pending && done.length && done.length < batches) mark(s => {
      if (!s.sending && !s.finished && fingerprint(s.completed) === fingerprint(done)) s.paused = true;
    });
    return { state: pending ? 'unknown' : done.length ? 'partial' : 'not_sent', done, pending,
      message: `已停止，不自动继续。已核实 ${done.join('、') || '无'}；结果未知 ${pending || '无'}。保留现场，勿重发。` };
  }
}

export class Cleanup {
  #permits = new Map();
  constructor(env) { this.env = env; }
  clear() { this.#permits.clear(); }
  revoke(client, ref) { this.#permits.delete(keyOf(ref, client)); }
  has(client, ref) { return this.#permits.has(keyOf(ref, client)); }
  async request(ctx, client, work, ref, { signal, show, ...options }) {
    interactive(ctx, signal);
    ensure(signal && client.sessionKey, '缺少当前会话或有效的取消信号。');
    const key = client.sessionKey;
    const plan = await manualProgress(work, await cleanupPlan(client, work, ref, options), this.env);
    const shown = await show(plan.lines, !plan.enabled);
    if (!plan.enabled) return { state: 'preview', message: unsupported };
    if (shown !== true) return cancelled;
    const started = Date.now();
    if (await ctx.ui.confirm(plan.future ? '仅为该版本授权一次？' : '执行这次清理？', plan.lines.slice(0,2).join('\n'), { timeout: 60000 }) !== true) return cancelled;
    const fresh = await manualProgress(work, await cleanupPlan(client, work, ref, options), this.env);
    interactive(ctx, signal);
    ensure(plan.binding === fresh.binding && fingerprint(plan.lines) === fingerprint(fresh.lines) && Date.now() - started < 60000
      && key && key === client.sessionKey, '身份、清单、搁置代次或确认时效已变化。');
    if (!plan.future) return execute(client, work, fresh, () => !signal.aborted && client.sessionKey === key, this.env);
    this.#permits.set(keyOf(ref, client), { options, binding: fresh.binding, key, work, ref });
    return { state: 'armed', message: '仅当前实例和指定版本有效，可随时撤销。' };
  }
  async observe(p, client) {
    const id = keyOf(p, client), permit = this.#permits.get(id);
    if (!permit || permit.running) return;
    const valid = () => this.#permits.get(id) === permit && permit.key === client.sessionKey;
    if (!valid() || p.revisionId !== permit.ref.revisionId || p.digest !== permit.ref.digest || p.state === 'closed') {
      this.#permits.delete(id); return { state: 'expired', message: '身份、版本或状态变化，清理授权已失效。' };
    }
    if (p.state !== 'merged') return;
    permit.running = true;
    try {
      const plan = await cleanupPlan(client, permit.work, permit.ref, { ...permit.options, future: false });
      ensure(plan.binding === permit.binding && valid(), '清理授权或文件已变化。');
      return await execute(client, permit.work, plan, valid, this.env);
    } catch (error) { return { state: 'blocked', message: error instanceof Problem ? error.message : '清理证据不完整。' }; }
    finally { if (this.#permits.get(id) === permit) this.#permits.delete(id); }
  }
}
