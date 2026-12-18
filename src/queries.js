import { Client, Problem, profiles, selectProfile, targetOf } from './api.js';

import { queueStatus } from './queue.js';

export const labels = { mine: '我的 PR', inbox: '待我评审', rereview: '待复审', detail: 'PR 详情' };

export async function connect(input, { signal, cache, select, env } = {}) {
  const target = targetOf(input);
  const profile = await selectProfile(await profiles(env), target, select);
  const client = await new Client(profile, { signal, cache, env }).verify();
  if (!input) return { client };
  const choices = await client.resolve(target);
  if (choices.length === 1) return { client, ref: choices[0] };
  const names = choices.map(p => `${p.streamId}#${p.number} · ${p.stream} · ${p.title} (id:${p.id})`);
  if (!select) throw new Problem(`同号 PR，请指定流：${choices.map(p => `${p.streamId}#${p.number}`).join('、')}`);
  const ref = choices[names.indexOf(await select('多个 Stream 存在同号 PR', names))];
  if (!ref) throw new Problem('已取消选择 PR。');
  return { client, ref };
}

function nextStep(p) {
  if (p.warnings.length) return '部分信息不可用，先核对权限或刷新。';
  if (p.state === 'merged') return p.queue?.message || 'PR 显示已合入；实际合入版本和 CL 尚未核实。';
  if (p.state === 'closed') return 'PR 已关闭。';
  if (p.jobs?.length) return '查看队列任务和目标版本；排队不代表合入。';
  if (p.checks?.some(failed)) return '核对失败的检查、尝试次数和可见的错误位置。';
  if (p.vetoes?.length) return '查看要求修改的评审和未解决讨论。';
  if (p.required > p.approvals) return `还需 ${p.required - p.approvals} 人批准，核对负责人要求。`;
  if (p.blockers?.length) return '按合入报告逐项处理阻塞。';
  if (p.state === 'draft') return '核对草稿内容。';
  return p.mergeable === true ? '服务端报告可合入，尚未发起入队。' : '核对当前版本的合入条件。';
}

function failed(run) {
  return ['failure', 'timed_out', 'action_required'].includes(run.conclusion);
}

// The command and the model use the same verified client and normalized result, never raw REST responses.
export async function query(client, view, ref) {
  const base = { view, identity: client.identity };
  if (view === 'detail') {
    if (!ref) throw new Problem('请指定目标 PR。');
    const p = await client.detail(ref);
    if (p.state === 'merged') p.queue = await queueStatus(client, p);
    return { ...base, ...p, next: nextStep(p), checkedAt: Date.now() };
  }
  if (!['mine', 'inbox', 'rereview'].includes(view)) throw new Problem('未知的查询类型。');
  const list = view === 'mine' ? await client.mine() : await client.inbox();
  const items = view === 'rereview' ? list.items.filter(p => p.rereview) : list.items;
  return { ...base, checkedAt: Date.now(), ...list, items };
}

export function detailLines(p) {
  const out = [`#${p.number}  ${p.title}`, `${p.stream} · id:${p.id} · ${p.author} · ${p.state}`,
    `R${p.rev} · 源 CL ${p.cl ?? '未知'} · Revision ID ${p.revisionId}`];
  if (p.why) out.push(`待办：${p.why}`);
  if (p.warnings.length) out.push(...p.warnings.map(w => `⚠ ${w}`));
  out.push(...(p.blockers || []).map(b => `阻塞：${b}`), `下一步：${p.next}`, '', 'Checks · 最新尝试');
  if (!p.checks?.length) out.push(p.checks ? '未返回检查记录' : '检查不可见');
  for (const c of [...(p.checks || [])].sort((a,b) => Number(failed(b)) - Number(failed(a)))) {
    out.push(`${c.name} · 第 ${c.attempt} 次 · ${c.conclusion || c.status}`);
    if (c.evidence) out.push(c.evidence);
    else if (failed(c)) out.push('没有可见的失败摘要，无法推断原因。');
    for (const loc of c.locations) out.push(`${loc.path}:${loc.line}  ${loc.message}`);
  }
  out.push('', `审批 · 有效 ${p.approvals ?? '未知'} / 最低 ${p.required ?? '未提供'}`);
  for (const user of p.vetoes || []) out.push(`仍有效的修改要求：${user}`);
  for (const r of p.decisions || []) out.push(`${r.user} · ${r.state} · ${r.revisionId === p.revisionId ? '当前版' : `Revision ID ${r.revisionId}`}`);
  out.push('', `讨论 · 未解决 ${p.unresolved ?? '未知'}，其中过期 ${p.outdatedUnresolved ?? '未知'}`);
  for (const t of p.discussions || []) {
    out.push(`T${t.id} ${t.resolved ? '已解决' : '未解决'}${t.outdated ? ' · 已过期' : ''} · ${t.current ? '当前' : '原位置'} ${t.at}:${t.line ?? '?'}`);
    if (t.current) out.push(`原锚点：Revision ID ${t.anchor.revisionId} · ${t.anchor.side} ${t.anchor.path}:${t.anchor.line}`);
    if (t.last) out.push(t.last);
  }
  out.push('', '合并队列');
  if (p.queue) out.push(p.queue.message);
  else if (!p.jobs?.length) out.push(p.jobs ? '未见活动任务，不能据此判定已合入。' : '队列不可见');
  for (const j of p.jobs || []) out.push(`${j.state} · Revision ID ${j.revisionId}${j.revisionId !== p.revisionId ? '（非当前版）' : ''}`);
  return [...out, '', p.url];
}
