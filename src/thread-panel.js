import { Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { Client, explain, profiles, Problem } from './api.js';
import { actions, decide, discuss, recover } from './discussion.js';
import { verdicts } from './verdict.js';
import { Journal } from './journal.js';
import { Ledger, operations } from './operations.js';
import { queueEvidence } from './queue.js';
import { batchEvidence } from './batch-review.js';
import { authorEvidence } from './delivery.js';

// The control hint is separate from all remote text. Resizing resets the read position.
export function showPreview(ctx, lines, readOnly = false, back = '返回') {
  return ctx.ui.custom((tui, theme, _keys, done) => {
    let top = 0, last = -1, page = 1, size;
    return {
      invalidate() {},
      render(width) {
        const w = Math.max(1, width - 2), h = tui.terminal.rows - 7;
        const clip = text => truncateToWidth(text, w, '…');
        if (size !== `${w}/${h}`) top = 0;
        size = `${w}/${h}`;
        if (h < 2 || w < 25) {
          last = -1;
          return [clip('请放大终端或按 Esc 取消')];
        }
        const rows = lines.flatMap(line => line ? wrapTextWithAnsi(line, w) : ['']);
        page = h;
        last = Math.max(0, rows.length - page);
        const hint = readOnly ? `↑↓ 空格翻页 · Esc ${back}` : top === last ? 'Enter 打开确认框 · Esc 取消' : '↓ / PgDn 继续核对 · Esc 取消';
        return [theme.fg('warning', clip(`P4PR · ${readOnly ? '只读预览' : '操作预览'}  ${Math.min(rows.length, top + page)}/${rows.length}`)),
          ...rows.slice(top, top + page).map(clip), theme.fg('accent', clip(hint))];
      },
      handleInput(data) {
        const key = k => matchesKey(data, k);
        if (key(Key.escape) || key('q')) return done(false);
        if (!readOnly && key(Key.enter) && top === last) return done(true);
        if (key(Key.down) || key(Key.up)) top += key(Key.down) ? 1 : -1;
        if (readOnly && key(Key.space)) top += page;
        if (key(Key.pageUp) || key(Key.pageDown)) top += (key(Key.pageDown) ? 1 : -1) * page;
        top = Math.max(0, Math.min(top, last));
        tui.requestRender();
      },
    };
  });
}

export function requestDiscussion(ctx, client, p, params, signal) {
  return discuss(ctx, client, p, params, { signal, show: lines => showPreview(ctx, lines) });
}

export async function openDiscussion(ctx, client, p, signal) {
  if (!p.discussions?.length || p.warnings.length) throw new Problem('暂无可操作的公开讨论，请先刷新详情。');
  const choices = p.discussions.map(t => `T${t.id} · ${t.resolved ? '已解决' : '未解决'}${t.outdated ? ' · 过期' : ''} · ${t.at}:${t.line} · ${t.last}`);
  const t = p.discussions[choices.indexOf(await ctx.ui.select('选择一条已公开讨论', choices))];
  if (!t) return;
  const options = ['reply', t.resolved ? 'unresolve' : 'resolve'];
  const names = options.map(k => actions[k]);
  const action = options[names.indexOf(await ctx.ui.select(`T${t.id} · 每次只执行一步`, names))];
  if (!action) return;
  let body;
  if (action === 'reply') {
    body = await ctx.ui.editor(`T${t.id} · 拟写回复（下一步预览，不会直接发送）`, '');
    if (body == null) return;
    body = body.replaceAll('\r\n', '\n');
  }
  const result = await requestDiscussion(ctx, client, p, { action, body, revisionId: p.revisionId, threadId: t.id }, signal);
  ctx.ui.notify(result.message, 'info');
}

export function requestVerdict(ctx, client, p, params, book, signal) {
  return decide(ctx, client, p, params, { book, signal, show: lines => showPreview(ctx, lines) });
}

export async function openVerdict(ctx, client, p, book, signal) {
  const names = Object.values(verdicts);
  const action = Object.keys(verdicts)[names.indexOf(await ctx.ui.select('单独表态 · 不提交任何草稿', names))];
  if (!action) return;
  const body = await ctx.ui.editor(`${verdicts[action]} · ${action === 'approved' ? '说明可留空' : '请说明依据'} · 下一步预览`, '');
  if (body == null) return;
  const result = await requestVerdict(ctx, client, p, { action, revisionId: p.revisionId, body: body.replaceAll('\r\n', '\n') }, book, signal);
  ctx.ui.notify(result.message, 'info');
}

const stateLabels = { unknown: '结果未知，不得重发', not_sent: '确定未执行', done: '已完成' };
const operationLabels = { ...actions, ...verdicts, ...operations };
async function flows(client, ledger, work) {
  const results = [];
  for (const record of ledger.list()) {
    try {
      const proof = ['enqueue', 'dequeue'].includes(record.action) ? await queueEvidence(client, record)
        : record.action === 'batch' ? await batchEvidence(client, record) : await authorEvidence(client, record, work);
      if (proof?.state === 'unknown') Object.assign(record, ledger.patch(record.id, proof));
      if (proof && proof.state !== 'unknown') results.push(ledger.patch(record.id, { ...proof, state: 'done' }));
      else results.push({ ...record, reason: record.action === 'batch' ? `草稿 ${record.reviewId ?? '待核实'} · 已核实新增 ${record.added.length}/${record.hashes.length} 条（ID ${record.added.map(x => x[0]).join('、') || '无'}），整份发布未证实，勿重发。`
        : '未获得唯一证据；涉及本地搁置请在原工作区手动回查。' });
    } catch (error) { results.push({ ...record, reason: explain(error) }); }
  }
  return results;
}
const objectLabel = r => r.prId ? `PR id:${r.prId} R${r.rev}` : `CL ${r.cl}`;
export async function openRecovery(ctx, client, local) {
  const journal = new Journal(client), ledger = new Ledger(client);
  let work;
  for (;;) {
    const checked = [...await recover(client), ...await flows(client, ledger, work)];
    const entries = [...checked, ...[...journal.list(true), ...ledger.list(true)].filter(x => x.state === 'done' && !checked.some(r => r.id === x.id))];
    if (!entries.length) return ctx.ui.notify('当前账号没有操作记录。', 'info');
    const choices = entries.map((r, i) => `${i + 1}. ${r.state === 'unknown' && r.added?.length ? '部分已暂存，发布未证实' : stateLabels[r.state]} · ${operationLabels[r.action]} · ${objectLabel(r)}${r.threadId ? ` T${r.threadId}` : ''}${r.acknowledged ? ' · 已读' : ''}`);
    const row = entries[choices.indexOf(await ctx.ui.select(`未完成操作和近期结果 · ${client.identity}`, choices))];
    if (!row) return;
    const note = row.evidence || row.reason || '发送前停止；如需继续，从当前详情重新预览与确认。';
    const title = `${stateLabels[row.state]} · ${operationLabels[row.action]} · ${new Date(row.started).toLocaleString('zh-CN')}\n`
      + `Stream ${row.streamId} · ${objectLabel(row)}${row.revisionId ? ` (ID ${row.revisionId})` : ''}${row.threadId ? ` · T${row.threadId} v${row.version}` : ''}\n`
      + `${note}${row.receipt ? ` · 对象 ID ${row.receipt}` : ''}`;
    const mark = '标记人工已处理（只停止提醒，不改变结果）';
    const options = ['只读重新核对', ...(row.state !== 'done' && !row.acknowledged ? [mark] : []), '返回'];
    const choice = await ctx.ui.select(title, options);
    if (choice === mark) {
      if (row.flow) ledger.patch(row.id, { acknowledged: true }); else journal.acknowledge(row.id);
    }
    if (choice === options[0] && ['shelve','replace'].includes(row.action) && local) work = await local();
    if (!choice || choice === '返回') return;
  }
}

export async function startupRecovery(ctx, signal) {
  if (ctx.mode !== 'tui' || !ctx.hasUI) return;
  try {
    if (!Journal.exists()) return;
    const candidates = await profiles();
    if (candidates.length !== 1) return; // Never choose a different account in the background.
    const client = new Client(candidates[0], { signal });
    const ledger = new Ledger(client);
    if (!new Journal(client).list().length && !ledger.list().length) return;
    await client.verify();
    const checked = [...await recover(client), ...await flows(client, ledger)];
    const pending = checked.filter(row => row.state !== 'done' && !row.acknowledged);
    if (signal.aborted) return;
    if (pending.length) ctx.ui.setStatus('p4pr', `P4PR · 未完成 ${pending.length} · /p4pr U`);
    else if (checked.some(r => r.state === 'done') && ctx.isIdle()) ctx.ui.notify('P4PR 已核对先前操作，无需重发。', 'info');
  } catch (error) {
    if (!signal.aborted) ctx.ui.setStatus('p4pr', `P4PR · 恢复暂停：${explain(error)}`);
  }
}
