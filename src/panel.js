import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { explain } from './api.js';
import { query, labels, detailLines } from './queries.js';

const clock = at => new Date(at).toLocaleTimeString('zh-CN', { hour12: false });
const clamp = (n, max) => Math.max(0, Math.min(n, max));

export function panel({ client, ref, position, status }, tui, theme, done) {
  let view = position.view || 'mine', page = ref ? 'detail' : 'list';
  let list, detail, index = 0, scroll = 0, maxScroll = 0;
  let listError, detailError, busy = false, loading = false, closed = false;
  let listSeq = 0, detailSeq = 0, timer;
  const snapshots = new Map();
  const selected = () => ref || list?.items[index];
  const redraw = () => { if (!closed) tui.requestRender(); };
  const fg = (color, text) => theme.fg(color, text);
  const wide = () => tui.terminal.columns >= 88;
  function close(action) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    done(action);
  }
  function select(indexToShow, immediate = false) {
    index = clamp(indexToShow, (list?.items.length || 1) - 1);
    scroll = 0;
    clearTimeout(timer);
    const ticket = ++detailSeq;
    detail = detailError = undefined;
    loading = false;
    const item = selected();
    if (!item) return;
    if (!ref) position[view] = item.id;
    if (!wide() && page === 'list') return;
    loading = true;
    timer = setTimeout(async () => {
      try {
        const result = await query(client, 'detail', item);
        if (ticket !== detailSeq || closed) return;
        if (item.revisionId && item.revisionId !== result.revisionId) {
          result.warnings.push('列表已换版，请刷新待办。');
          result.next = '核对新版后再继续。';
        } else result.why = item.why;
        detail = result;
      } catch (error) {
        if (ticket !== detailSeq || closed) return;
        detailError = explain(error);
        if (error.status === 401) invalidateIdentity();
      } finally {
        if (ticket === detailSeq) { loading = false; redraw(); }
      }
    }, immediate ? 0 : 150);
  }
  function invalidateIdentity() {
    list = detail = undefined;
    snapshots.clear();
    status('身份失效');
    listError = '身份失效，请关闭面板并重新登录。';
  }
  async function load(next, refresh = false) {
    const ticket = ++listSeq;
    ++detailSeq;
    clearTimeout(timer);
    ref = list = detail = listError = detailError = undefined;
    page = 'list';
    position.view = view = next;
    busy = true;
    redraw();
    try {
      if (refresh) {
        const key = client.sessionKey;
        await client.verify();
        if (key !== client.sessionKey) snapshots.clear();
      }
      const result = await query(client, next);
      if (ticket !== listSeq || closed) return;
      list = result;
      snapshots.set(view, list);
      if (view === 'inbox') status(`待我评审 ${list.items.length}`);
      select(list.items.findIndex(x => x.id === position[view]), true);
    } catch (error) {
      if (ticket !== listSeq || closed) return;
      listError = explain(error);
      if (error.status === 401) invalidateIdentity();
      else if (!error.status || error.status >= 500 || error.status === 429) {
        list = snapshots.get(view);
        if (list) index = Math.max(0, list.items.findIndex(x => x.id === position[view]));
      }
    } finally {
      if (ticket === listSeq) { busy = false; redraw(); }
    }
  }
  if (ref) select(0, true);
  else void load(view);

  function detailRows(width) {
    if (loading) {
      const item = selected();
      const title = item?.title ? [fg('accent', truncateToWidth(`#${item.number}  ${item.title}`, width, '…'))] : [];
      return [...title, fg('muted', '正在核对当前版本…')];
    }
    if (detailError) return wrapTextWithAnsi(fg('error', detailError), width);
    if (!detail) return [];
    return detailLines(detail).flatMap((line, i) => {
      const color = i === 0 || line.startsWith('下一步') ? 'accent' : /^(阻塞|⚠)| · failure$/.test(line) ? 'warning' : null;
      return line ? wrapTextWithAnsi(color ? fg(color, line) : line, width) : [''];
    });
  }
  return {
    invalidate() {},
    dispose() { closed = true; clearTimeout(timer); },
    render(width) {
      const w = Math.max(1, width - 2), h = Math.max(1, tui.terminal.rows - 5);
      const clip = (text, n = w) => truncateToWidth(text, n, '…');
      const split = w >= 86 && page === 'list';
      const title = page === 'list' ? labels[view] : 'PR 详情';
      const canDiscuss = page === 'detail' && detail?.discussions?.length && !detail.warnings.length
        && ['open', 'draft'].includes(detail.state) && client.canDiscuss(detail.streamId);
      const lines = [fg('accent', `P4PR  /  ${title}  ·  ${canDiscuss ? 'T 讨论操作' : '只读'}`), fg('muted', client.identity)];
      if (listError) lines.push(fg('warning', `${list ? `已过期 ${clock(list.checkedAt)} · ` : ''}${listError}`));
      else if (page === 'list' && list?.warnings.length) lines.push(fg('warning', `局部失败 ${list.warnings.length} · ${list.warnings[0]}`));
      const height = Math.max(1, h - lines.length - 1);
      let hint = w < 85 ? '↑↓ Tab C提审 W跟进 R复审 Enter详情 U恢复 F刷新 Q关' : '↑↓ 选择 · Tab 切换 · C 提审预览 · W 跟进 · R 复审 · Enter 详情 · U 恢复 · F 刷新 · Q 关闭';
      if (page === 'detail') {
        const body = detailRows(w);
        if (detail?.discussions?.length && !canDiscuss) {
          body.push(...wrapTextWithAnsi('讨论只读：需要完整的活动 PR 详情、本机写入开关和账号的评审权限。', w));
        }
        maxScroll = Math.max(0, body.length - height);
        scroll = clamp(scroll, maxScroll);
        lines.push(...body.slice(scroll, scroll + height));
        hint = `↑↓ ${scroll+1}/${maxScroll+1} ${detail ? 'G操作 W跟进 Enter差异 ' : ''}F刷新 Esc返回 Q关`;
      } else if (busy) lines.push('正在读取列表…');
      else if (!list?.items.length) {
        if (listError || list?.warnings.length) lines.push('列表不完整，无法确定待办数量。');
        else lines.push(`暂无待办 · ${clock(list.checkedAt)}`);
      } else {
        const left = split ? Math.min(43, Math.floor(w * 0.39)) : w;
        if (split && !loading && !detail && !detailError && !listError) select(index, true);
        const right = split ? detailRows(w - left - 3) : [];
        const capacity = Math.max(1, Math.floor(height / 2));
        const start = clamp(index - Math.floor(capacity / 2), list.items.length - capacity);
        const rows = [];
        for (const [i,p] of list.items.slice(start, start + capacity).entries()) {
          const active = start + i === index;
          const row = clip(`${active ? '›' : ' '} #${p.number} ${p.title}`, left);
          rows.push(active ? fg('accent', row) : row);
          rows.push(fg('muted', clip(`  ${p.stream} · ${p.why || p.state}`, left)));
        }
        // Keep the divider fixed even when the new PR's details are still loading.
        for (let i = 0; i < height; i++) {
          const row = rows[i] || '';
          lines.push(split ? `${row}${' '.repeat(Math.max(0, left - visibleWidth(row)))} │ ${right[i] || ''}` : row);
        }
        if (listError) hint = '历史快照 · F 刷新 · Tab 切换 · Q 关闭';
      }
      // Pi positions the custom editor by its rendered row count, including blank rows.
      while (lines.length < h - 1) lines.push('');
      return [...lines.slice(0, Math.max(1, h - 1)), fg('muted', hint)].map(s => clip(s));
    },
    handleInput(data) {
      const key = k => matchesKey(data, k);
      if (key('q')) return close();
      if (key('c') && page === 'list') return close({ author: true });
      if (key('w') && (page === 'list' || detail)) return close({ watch: true, focus: page === 'detail' ? detail : undefined });
      if (key('g') && page === 'detail' && detail && !loading) return close({ manage: true, focus: detail });
      if (key('u') && !busy && client.sessionKey) return close({ recovery: true, focus: page === 'detail' ? detail : undefined });
      if (key(Key.escape)) {
        if (page === 'detail') {
          if (ref) return void load(view);
          page = 'list';
        } else if (view === 'rereview') return void load('inbox');
        else return close();
      } else if (key('f') && !busy) {
        if (page === 'detail') select(index, true);
        else void load(view, true);
      } else if (page === 'detail') {
        if (key(Key.enter) && detail && !loading) return close({ review: detail });
        if (key('t') && detail?.discussions?.length && !detail.warnings.length && ['open', 'draft'].includes(detail.state)
          && client.canDiscuss(detail.streamId)) return close({ thread: detail });
        if (key(Key.up) || key(Key.down)) scroll += key(Key.up) ? -1 : 1;
        if (key(Key.pageUp) || key(Key.pageDown)) scroll += (key(Key.pageUp) ? -1 : 1) * Math.max(1, tui.terminal.rows - 8);
      } else if (key(Key.tab)) void load(view === 'mine' ? 'inbox' : 'mine');
      else if (key('r')) void load('rereview');
      else if (selected() && !busy && !listError) {
        if (key(Key.up) || key(Key.down)) {
          const next = index + (key(Key.up) ? -1 : 1);
          if (next < 0 || next >= list.items.length) return;
          select(next);
        }
        if (key(Key.enter)) {
          page = 'detail'; scroll = 0;
          if (!detail && !loading) select(index, true);
        }
      }
      redraw();
    },
  };
}
