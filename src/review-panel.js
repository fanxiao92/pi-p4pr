import { Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { clean, explain } from './api.js';
import { review } from './review.js';
import { publishBatch } from './batch-review.js';
import { openVerdict, showPreview } from './thread-panel.js';

const clamp = (n, max) => Math.max(0, Math.min(n, max));
const mark = d => d ? (d.selected ? '[✓]' : '[ ]') : '   ';

// Return to the command before opening native dialogs; Pi only owns one custom editor at a time.
export async function openReview(ctx, client, ref, book, signal) {
  const state = { page: 'files', file: 0, line: 0, draft: 0, message: '' };
  const read = (from, fileId) => review(client, ref, { revisionId: ref.revisionId, from, fileId });
  let p = await read();
  state.canDecide = client.canDecide(p.streamId) && p.author !== client.user && ref.state === 'open' && !ref.warnings.length;
  while (true) {
    const action = await ctx.ui.custom((tui, theme, _keys, done) =>
      reviewPanel(tui, theme, done, state, p, book.describe(client, p)));
    if (!action || action.type === 'close') return 'close';
    if (action.type === 'back') return 'back';
    state.message = '';
    if (action.type === 'compare') {
      const choices = ['本版基线', ...p.older.map(n => `R${n} → R${p.rev}`)];
      const index = choices.indexOf(await ctx.ui.select('选择左侧版本（右侧始终是当前快照）', choices));
      if (index < 0) continue;
      p = await read(p.older[index - 1]);
      state.page = 'files'; state.file = 0;
    } else if (action.type === 'file') {
      p = await read(p.from, action.fileId);
      state.page = 'diff'; state.line = 0;
    } else if (action.type === 'verdict') {
      await openVerdict(ctx, client, ref, book, signal);
      return 'back';
    } else if (action.type === 'preview') {
      try {
        const result = await publishBatch(ctx, client, ref, book, { signal, show: (rows, readOnly) => showPreview(ctx, rows, readOnly) });
        state.message = result.message;
      }
      catch (error) { state.message = explain(error); }
    } else if (action.type === 'mark') {
      book.mark(client, p);
    } else if (action.type === 'edit') {
      const { side, line, note } = action;
      const value = await ctx.ui.editor(`仅本地拟稿 · ${p.file.path} · ${side}:${line} · Esc 取消`, note?.body || '');
      if (value === undefined) continue;
      try {
        book.save(client, p, side, line, value.replaceAll('\r\n', '\n'));
        state.message = '已存于本次会话，未发送。';
      } catch (error) { state.message = explain(error); }
    }
  }
}

function reviewPanel(tui, theme, done, s, p, { files, coverage, notes }) {
  const fg = (c, t) => theme.fg(c, t);
  const index = () => s.page === 'files' ? 'file' : s.page === 'diff' ? 'line' : 'draft';
  const entries = () => s.page === 'files' ? files : s.page === 'diff' ? p.diff.lines : notes;
  const anchor = row => {
    if (!row || p.from) return {};
    const side = row.right ? 'RIGHT' : 'LEFT', line = row.right || row.left;
    return { side, line, note: notes.find(d => d.fileId === p.file.fileId && d.side === side && d.line === line) };
  };
  function text(item) {
    if (s.page === 'files') return `${p.from ? item.action : item.coverage}  ${item.path} · ${item.type}`;
    if (s.page === 'drafts') return `${mark(item)} ${item.path} ${item.side}:${item.line}  ${clean(item.body, 4000)}`;
    const { note } = anchor(item);
    const sign = item.kind === 'delete' ? '-' : item.kind === 'add' ? '+' : ' ';
    return `${mark(note)} ${item.left ?? '·'}│${item.right ?? '·'} ${sign} ${item.text}`;
  }
  let top = 0, max = 0;
  return {
    invalidate() {},
    render(width) {
      const w = Math.max(1, width - 2), height = Math.max(5, tui.terminal.rows - 5);
      const clip = t => truncateToWidth(t, w, '…');
      const mode = s.page === 'files' ? '文件' : s.page === 'diff' ? '差异' : '本地拟稿';
      const out = [fg('accent', `#${p.number} · ${mode} · ${p.left} → ${p.right}`)];
      if (s.page === 'diff') {
        out.push(`${p.file.path} · ${p.from ? '对比不作行评' : files.find(f => f.fileId === p.file.fileId).coverage} · 仅差异片段`);
        if (p.diff.baseChanged) out.push(fg('warning', '基线已变化；左侧是旧快照，不是新版基线。'));
        if (p.diff.reason) out.push(fg('warning', p.diff.reason));
      } else if (s.page === 'files') {
        out.push(p.from ? `两版清单并集 ${p.total} · 受限 ${p.restricted} · 不计入基线审查`
          : `已审 ${coverage.reviewed} · 部分 ${coverage.partial} · 未审 ${coverage.unreviewed}（含受限 ${coverage.restricted}）`);
      }
      if (!p.from) out.push(fg('muted', `拟稿 ${notes.length} · 勾选 ${notes.filter(d => d.selected).length} · 仅本地会话`));
      if (s.message) out.push(fg('warning', s.message));
      const help = s.page === 'files' ? `↑↓ 选择  Enter 查看  V 对比  ${p.from ? '' : 'D 拟稿  '}${s.canDecide && !p.from ? 'A 表态  ' : ''}Esc 返回  Q 退出`
        : s.page === 'drafts' ? '↑↓ 选择  空格 勾选  Enter 核对服务端草稿（只读）  Esc 返回  Q 退出'
        : p.from ? '↑↓ 选行  Esc 返回  Q 退出' : '↑↓ 选行  E 编辑  空格 勾选  M 标记  D 拟稿  Esc 返回  Q 退出';
      const footer = wrapTextWithAnsi(help, w).map(t => fg('muted', t));
      const rows = entries(), at = s[index()];
      const room = Math.max(1, height - out.length - footer.length);
      if (!rows.length) out.push(s.page === 'files' ? '没有可见文件。' : s.page === 'drafts' ? '暂无本地拟稿。' : '没有可定位的行。');
      else {
        const start = clamp(at - Math.floor(room / 2), rows.length - room);
        const before = rows.slice(start, at).map(row => clip(`  ${text(row)}`));
        const focus = wrapTextWithAnsi(`› ${text(rows[at])}`, w);
        const note = s.page === 'diff' && anchor(rows[at]).note;
        if (note) focus.push(...wrapTextWithAnsi(`  拟稿：${clean(note.body, 4000)}`, w));
        max = Math.max(0, focus.length - room);
        top = clamp(top, max);
        out.push(...before.slice(0, Math.max(0, room - focus.length)), ...focus.slice(top, top + room).map(t => fg('accent', t)));
        for (const row of rows.slice(at + 1, at + room)) {
          if (out.length >= height - footer.length) break;
          out.push(clip(`  ${text(row)}`));
        }
        if (max) footer[0] = fg('muted', `PgUp/PgDn 长行 ${top + 1}/${max + 1} · ↑↓ 选行 · Esc 返回`);
      }
      // Wrapped focus rows and inline drafts must not move the panel or its footer.
      while (out.length < height - footer.length) out.push('');
      return [...out, ...footer].slice(0, height).map(clip);
    },
    handleInput(data) {
      const key = k => matchesKey(data, k);
      const item = entries()[s[index()]];
      s.message = '';
      if (key('q')) return done({ type: 'close' });
      if (key(Key.escape)) {
        if (s.page === 'files') return done({ type: 'back' });
        s.page = s.page === 'drafts' ? s.back : 'files'; top = 0;
      } else if (key(Key.pageUp) || key(Key.pageDown)) top = clamp(top + (key(Key.pageUp) ? -1 : 1) * Math.max(1, tui.terminal.rows - 14), max);
      else if (key(Key.up) || key(Key.down)) {
        s[index()] = clamp(s[index()] + (key(Key.up) ? -1 : 1), entries().length - 1); top = 0;
      } else if (s.page === 'files' && key('v')) return done({ type: 'compare' });
      else if (s.page === 'files' && item && key(Key.enter)) return done({ type: 'file', fileId: item.fileId });
      else if (p.from) s.message = '请切回本版基线后定位意见。';
      else if (s.page === 'files' && s.canDecide && key('a')) return done({ type: 'verdict' });
      else if (s.page === 'drafts' && key(Key.enter)) return done({ type: 'preview' });
      else if (s.page !== 'drafts' && key('d')) { s.back = s.page; s.page = 'drafts'; s.draft = 0; top = 0; }
      else if (item && s.page === 'diff' && key('e')) return done({ type: 'edit', ...anchor(item) });
      else if (item && s.page === 'diff' && key('m')) return done({ type: 'mark' });
      else if (item && s.page !== 'files' && key(Key.space)) {
        const note = s.page === 'drafts' ? item : anchor(item).note;
        if (note) note.selected = !note.selected;
        else s.message = '先按 E 保存本行拟稿。';
      }
      tui.requestRender();
    },
  };
}
