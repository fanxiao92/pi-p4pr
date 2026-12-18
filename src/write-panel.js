import { queueStatus, changeQueue } from './queue.js';
import { promote } from './delivery.js';
import { showPreview } from './thread-panel.js';
import { ensure } from './operations.js';

export async function manage(ctx, client, p, { signal, local, cleanup, action }) {
  const { ui } = ctx;
  const show = (lines, readOnly) => showPreview(ctx, lines, readOnly);
  const options = { signal, show };
  if (!action) {
    const choices = [['status','核对任务与合入结果']];
    if (p.state === 'open') choices.push(p.jobs?.length ? ['dequeue','预览单独出队'] : ['enqueue','预览单独入队']);
    if (p.author === client.user) {
      if (p.state === 'draft') choices.push(['promote','预览草稿转正式']);
      if (p.cl && p.state !== 'closed') choices.push(['cleanup', p.state === 'merged' ? '安全清理核对' : '查看单次清理条件（默认关闭）']);
      if (cleanup.has(client, p)) choices.push(['revoke','撤销本实例的一次清理授权']);
    }
    const names = choices.map(x => x[1]);
    action = choices[names.indexOf(await ui.select(`${client.identity} · id:${p.id} · R${p.rev} · 服务端可能自动入队`, names))]?.[0];
    if (!action) return;
  }
  if (action === 'status') {
    const q = await queueStatus(client, p);
    await show([client.identity, `id:${p.id} · R${p.rev} · ${p.digest}`, q.message,
      ...p.blockers || [], '服务端可能自动排队；只有核实合入才算完成。'], true);
    return { state: 'read', message: q.message };
  }
  if (action === 'revoke') {
    cleanup.revoke(client, p);
    return { state: 'revoked', message: '已撤销，未发出的步骤不会执行。' };
  }
  if (action === 'cleanup') {
    const work = await local();
    let keep = true, sync = true;
    for (;;) {
      const names = [`[${sync ? '✓' : ' '}] 更新 have（不下载）`, `[${keep ? '✓' : ' '}] 保留搁置与源 CL`, '核对整单（当前 P4 仅预览）'];
      const i = names.indexOf(await ui.select(`CL ${p.cl} · 默认保留磁盘`, names));
      if (i < 0 || signal.aborted) return;
      if (i === 0) sync = !sync;
      if (i === 1) keep = !keep;
      if (i === 2) break;
    }
    return cleanup.request(ctx, client, work, p, { ...options, future: p.state !== 'merged', keep, sync });
  }
  if (action === 'promote') return promote(ctx, client, p, options);
  ensure(['enqueue','dequeue'].includes(action), '未知操作。');
  return changeQueue(ctx, client, p, action, options);
}
