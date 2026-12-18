import { modelAvailable, watchSummary } from './watch.js';
import { periods } from './watch-store.js';

const names = { on: '跟进', pause: '暂停查询', stop: '已停止', ended: '已结束' };
const labels = { queue: '队列执行', checks: '检查中', inbox: '收件箱', waiting: '等待评审', draft: '草稿' };
const time = n => n ? new Date(n).toLocaleString('zh-CN') : '尚未刷新';

export async function watchPanel(ctx, watch, p) {
  const { ui } = ctx, { store } = watch;
  const id = p?.id;
  for (;;) {
    const s = store.read(), item = s.items[id];
    const title = [watch.identity, watchSummary(s)];
    if (id) title.push(`id:${id} · ${names[item?.mode] || '未关注'} · ${time(item?.checkedAt)}`, item?.error || '');
    const options = [[(id ? item?.mode === 'on' : s.enabled) ? 'pause' : 'on',
      id ? item?.mode === 'on' ? '暂停此 PR 查询' : '关注或恢复此 PR' : s.enabled ? '暂停全部查询' : '恢复全部查询'],
      ['mute', (item || (!id && s))?.mute ? '恢复提醒' : '静音（继续查询）'], ['refresh','立即刷新（遵守限频和退避）']];
    if (id) options.push(['smart', `智能跟进：${item?.smart ? '开 · 关闭' : '关 · 使用模型分析此 PR 的新增变化'}`]);
    else options.push(['mine',`发现本人 PR：${s.mine ? '开' : '关'}`],['inbox',`收件箱：${s.inbox ? '开' : '关'}`],
      ['merged',`合入提醒：${s.merged ? '开' : '关'}`],['intervals','调整刷新周期']);
    options.push(['stop',id ? '停止跟进此 PR' : '停止全部并关闭自动发现']);
    if (!id) for (const x of Object.values(s.items)) {
      const todo = Object.keys(x.last?.facts || {}).filter(k => ['失败','要求修改','冲突','队列失败'].includes(k));
      options.push([x,`id:${x.id} · ${names[x.mode]} ${x.smart ? '智能' : ''} ${x.inbox ? '待审' : ''} ${todo.join('、')} ${x.error || ''} · ${time(x.checkedAt)}`]);
    }
    const choices = options.map(o => o[1]);
    const action = options[choices.indexOf(await ui.select(title.join('\n'), choices))]?.[0];
    if (!action || watch.controller.signal.aborted) return;
    if (typeof action === 'object') { await watchPanel(ctx, watch, action); continue; }
    if (action === 'intervals') {
      const keys = Object.keys(periods), names = keys.map(k => `${labels[k]} · ${s.intervals[k]} 秒`);
      const key = keys[names.indexOf(await ui.select('调整周期', names))];
      if (!key) continue;
      const value = await ui.editor('秒 · 收件箱至少 120 秒，其余至少 15 秒', String(s.intervals[key]));
      if (!value) continue;
      store.set(action, undefined, { [key]: Number(value) });
    } else if (action === 'smart') {
      if (!item?.smart) {
        if (!modelAvailable(ctx)) { ui.notify('没有可用模型，保留普通提醒。', 'warning'); continue; }
        const model = `${ctx.model.provider}/${ctx.model.id}`;
        if (await ui.confirm(`仅为 id:${id} 开启智能跟进？`, `会把新增失败或评审信息发送给 ${model}，可能产生费用。只分析，不执行工具。`, { timeout: 60000 }) !== true) continue;
        if (watch.controller.signal.aborted || !modelAvailable(ctx) || model !== `${ctx.model.provider}/${ctx.model.id}`) return;
        store.set('on', id);
      }
      store.set('smart', id, item?.smart ? false : `${ctx.model.provider}/${ctx.model.id}`);
    } else {
      if (action === 'stop' && await ui.confirm('停止跟进？', id ? `id:${id} 不再被自动发现。` : '所有关注和智能设置将移除。') !== true) continue;
      store.set(action, id, !(item || s)[action]);
    }
    if (!watch.controller.signal.aborted) void watch.tick();
  }
}
