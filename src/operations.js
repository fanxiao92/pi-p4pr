import { randomUUID } from 'node:crypto';
import { Problem } from './api.js';
import { Journal, hash } from './journal.js';

export const fingerprint = value => hash(JSON.stringify(value));
export const ensure = (ok, reason) => { if (!ok) throw new Problem(reason); };
export const operations = { enqueue: '入队', dequeue: '出队', create: '创建 PR', push: '更新版本', promote: '草稿转正式',
  shelve: '首次搁置', replace: '覆盖搁置', batch: '发布评论' };
export const cancelled = { state: 'cancelled', message: '已取消，未执行。' };
export function interactive(ctx, signal) {
  ensure(ctx.mode === 'tui' && ctx.hasUI === true && typeof ctx.ui?.confirm === 'function' && !signal?.aborted,
    '操作仅限本地 Pi 交互终端，会话结束或取消后不能继续。');
}

export class Ledger {
  constructor(client, env) { this.journal = new Journal(client, env); }
  transaction(fn) {
    return this.journal.transact('flows', { format: 1, records: [] }, state => fn(state.records));
  }
  list(all = false) {
    return this.transaction(rows => rows.filter(r => all || r.state !== 'done').reverse());
  }
  begin(op) {
    return this.transaction(rows => {
      const now = Date.now();
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i];
        if (r.state === 'done' && r.updated < now - 30 * 86400000) { rows.splice(i, 1); continue; }
        ensure(!(r.state === 'unknown' && (r.streamId === op.streamId && r.cl && r.cl === op.cl || r.prId && r.prId === op.prId)),
          '该目标有结果未知的操作。请打开 /p4pr U，只读核对，不能重发。');
        ensure(r.fingerprint !== op.fingerprint, '相同预览已执行，请核对近期操作。');
      }
      const row = { ...op, id: randomUUID(), started: now, updated: now, state: 'unknown', flow: true };
      rows.push(row);
      return row;
    });
  }
  patch(id, values) {
    return this.transaction(rows => {
      const row = rows.find(r => r.id === id);
      ensure(row && (!values.receipt || !row.receipt || row.receipt === values.receipt), '回执不一致，请核对原记录。');
      ensure(row.state !== 'done' || !values.state || values.state === 'done', '已完成的操作不能重放。');
      return Object.assign(row, values, { updated: Date.now() });
    });
  }
}

// No reusable approval state. Only the original intent and non-secret object fingerprints survive interruption.
export async function authorize(ctx, signal, show, inspect) {
  interactive(ctx, signal);
  const first = await inspect();
  if (first.skip) return first;
  const { lines, op } = first;
  if (await show(lines) !== true) return;
  interactive(ctx, signal);
  const until = Date.now() + 60000;
  if (await ctx.ui.confirm(`${operations[op.action]}？`, `${lines[0]}\n${lines[1]}\n仅授权本次预览列出的步骤。`, { timeout: 60000 }) !== true) return;
  interactive(ctx, signal);
  const fresh = await inspect();
  ensure(Date.now() < until && !fresh.skip && fingerprint([op, lines]) === fingerprint([fresh.op, fresh.lines]),
    '预览超时或目标、内容、权限发生变化，已停止。请重新核对。');
  interactive(ctx, signal);
  return { ...fresh, until };
}

export async function perform(ledger, op, send, verify) {
  const record = ledger.begin(op);
  let receipt;
  try { receipt = await send(record); } catch { /* A rejected transport is not proof of non-execution. */ }
  if (receipt) Object.assign(record, ledger.patch(record.id, { receipt }));
  let result;
  try { result = await verify(record); } catch { /* Retain the durable unknown marker. */ }
  ensure(result, '结果未知，禁止重发。请用 /p4pr U 核对原目标及已完成步骤。');
  ledger.patch(record.id, { ...result, state: 'done' });
  return { ...result, state: 'done', message: result.evidence };
}
