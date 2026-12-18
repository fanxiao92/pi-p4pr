import { explain, Problem } from './api.js';
import { authorQuery, previewCL, proposal, sourceLinks, sources, states } from './author.js';
import { showPreview } from './thread-panel.js';
import { deliver } from './delivery.js';

function differences(items) {
  return items.map(f => `${f.changes.join('、')} · ${f.path}（工作区 ${f.local || '无'} / 搁置 ${f.shelf || '无'}）`);
}

function lines(p, draft) {
  const { server, serverId, client, root, user, stream, mapping } = p.identity;
  const plan = p.source === 'shelf' || p.state === 'same' ? '复用原搁置，不重新搁置。'
    : p.state === 'unshelved' ? '需首次搁置，再核对实际搁置。' : '需单独确认覆盖原搁置，再核对结果；不能同时授权建单。';
  return [`CL ${p.cl} · ${sources[p.source]} · ${states[p.state]}`, p.status,
    `P4 ${user} @ ${server}${serverId ? ` · ${serverId}` : ''}`, `Client ${client} · ${root}`, `Stream ${stream} · 映射 ${mapping}`,
    `原 CL 描述（仅供参考）：${p.description || '无'}`, '', `本次范围 · ${p.files.length} 个文件`, p.scope,
    ...p.files.map(f => `${f.action} ${f.path} · ${f.type} · ${f.base ? `基线 #${f.base}` : '新文件'}`),
    ...(p.differences.length ? ['', '两份清单的差异（不合并内容）', ...differences(p.differences)] : []),
    '', draft ? '会话拟稿' : '本地模板 · 待编辑', `标题：${(draft || p.draft).title}`, ...(draft || p.draft).body.split('\n'),
    '', '后续步骤（本页不会执行）', plan, '核实站点、账号、关联 PR 与版本后才能决定新建或更新。',
    '', '所选版本相对打开基线的变更行（非全文）',
    ...p.files.flatMap(f => [`${f.action} ${f.path}`, ...(f.lines || []), ...(f.reason ? [`注意：${f.reason}`] : []),
      ...(f.lines?.length === 0 && !f.reason ? ['无文本行变化'] : [])])];
}

async function showLinks(ctx, work, number, getClient) {
  ctx.ui.setStatus('p4pr', `P4PR · 核对 CL ${number} 的历史关联…`);
  let links;
  try { links = await sourceLinks(work, number, getClient); }
  finally { ctx.ui.setStatus('p4pr', undefined); }
  const rows = [`CL ${links.cl} · ${links.identity}`, links.stream, `已核对本人可见 PR：${links.scanned}/${links.total}`, links.note];
  for (const p of links.items) rows.push('', `${p.streamId}#${p.number} · ${p.title} · ${p.state}`,
    `头版 R${p.rev} · 当前源 CL ${p.cl}${p.cl !== number ? '（已更换）' : ''}`,
    `匹配版本：${p.matched.map(n => `R${n}`).join('、')}`, `查看详情：/p4pr id:${p.id}`);
  await showPreview(ctx, rows, true);
}

export async function openAuthor(ctx, work, number, drafts, signal, getClient) {
  const ui = ctx.ui;
  if (!number) {
    const { identity, items } = await authorQuery(work, { view: 'list' });
    if (!items.length) return ui.notify('没有本人的编号 Pending CL。请先自行整理 Default，不会移动文件。', 'info');
    const names = items.map(c => `CL ${c.cl} · ${c.shelved ? '有搁置' : '未搁置'} · ${c.description || '无描述'}`);
    const selected = await ui.select(`${identity.user} · ${identity.client} · ${identity.stream} · 选择编号 Pending CL`, names);
    number = items[names.indexOf(selected)]?.cl;
    if (!number) return;
  }
  const select = async (title, names, diff) => {
    ui.setStatus('p4pr', undefined);
    const compare = '查看两份文件清单的差异';
    for (;;) {
      const choice = await ui.select(title, [compare, ...names]);
      if (choice !== compare) {
        if (choice) ui.setStatus('p4pr', `P4PR · 正在核对 CL ${number}…`);
        return choice;
      }
      await showPreview(ctx, [title, ...differences(diff)], true);
    }
  };
  const load = async source => {
    ui.setStatus('p4pr', `P4PR · 正在核对 CL ${number}…`);
    try { return await previewCL(work, number, { source, select }); }
    finally { ui.setStatus('p4pr', undefined); }
  };
  let p = await load();
  while (!signal.aborted) {
    const saved = drafts.get(p.snapshotId);
    await showPreview(ctx, lines(p, saved), true, '编辑或查关联');
    const options = ['编辑标题和描述', '重新核对并选择版本', '查询关联 PR（联网，只读）', '预览提审或更新（联网）', '返回'];
    const action = await ui.select(`CL ${p.cl} · ${sources[p.source]} · 预览不等于确认`, options);
    if (action === options[3] && !signal.aborted) {
      const modes = ['新建默认正式 PR · 已有 PR 保留原状态', '新建草稿 · 已有 PR 保留原状态'];
      const mode = await ui.select('仅选择创建模式，下一步核对关联和完整范围', modes);
      if (!mode) continue;
      const result = await deliver(ctx, await getClient(), work, p, saved || p.draft, { signal,
        mode: mode === modes[1] ? 'draft' : 'open', select: (label, names) => ui.select(label, names), show: rows => showPreview(ctx, rows) });
      ui.notify(result.message, 'info');
      if (result.state === 'done') return;
      continue;
    }
    if (action === options[2] && !signal.aborted) {
      try { await showLinks(ctx, work, p.cl, getClient); }
      catch (error) { ui.notify(explain(error), 'warning'); }
      continue;
    }
    if (action === options[1]) { p = await load(); continue; }
    if (action !== options[0] || signal.aborted) return;
    const draft = saved || p.draft;
    const title = await ui.editor('提审标题 · Esc 放弃本次编辑', draft.title);
    if (title === undefined) continue;
    const body = await ui.editor('提审描述 · 保存前重新核对范围 · Esc 放弃本次编辑', draft.body);
    if (body === undefined) continue;
    const current = await load(p.source);
    const text = proposal(current, { title, body, snapshotId: p.snapshotId });
    if (signal.aborted || drafts.get(p.snapshotId) !== saved) throw new Problem('会话或拟稿已变化，请重新打开。');
    drafts.set(p.snapshotId, text);
    p = current;
    ui.notify('已保存到当前会话，未搁置或提审。', 'info');
  }
}
