import { clean, Problem } from './api.js';

const change = '版本已变化，请重新打开详情，不沿用旧行号或拟稿。';
const positive = n => Number.isSafeInteger(n) && n > 0;
const order = ['未审查', '部分审查', '已审'];
const markKey = f => JSON.stringify([f.fileId, f.path, f.action, f.type]);

function compareFiles(current, previous) {
  const pairs = new Map();
  for (const [side, files] of [['head', current], ['old', previous]]) {
    for (const f of files) {
      const pair = pairs.get(f.match) || {};
      if (pair[side]) throw new Problem('文件标识重复，无法可靠对比。');
      pair[side] = f;
      pairs.set(f.match, pair);
    }
  }
  const files = [];
  for (const { head, old } of pairs.values()) {
    if ((head && !head.fileId) || (old && !old.fileId)) continue;
    const { path, action, fileId, type } = head || old;
    files.push({ fileId, path, type, action: !head ? '仅旧版' : previous.length && !old ? '仅新版' : action });
  }
  return { files, restricted: pairs.size - files.length, total: pairs.size };
}

// This is a bounded view of changed lines, never an assertion that the whole source was retrieved.
function excerpt(data) {
  const lines = [];
  const status = clean(data.status);
  let budget = 24000, reason = '';
  if (status !== 'DIFF_OK') reason = status === 'BINARY_SUMMARY' ? '二进制文件，没有文本差异' : '服务端只提供摘要';
  else if (data.degraded || data.passthrough_preview) reason = '服务端降级或只提供预览';
  let additions = 0, deletions = 0;
  if (status === 'DIFF_OK') {
    outer: for (const h of data.hunks || []) {
      for (const item of h.lines) {
        const { kind, old_line: left, new_line: right, content } = item;
        const valid = kind === 'add' ? positive(right) && left == null : kind === 'delete' ? positive(left) && right == null
          : kind === 'context' && positive(left) && positive(right);
        if (!valid || typeof content !== 'string') throw new Problem('差异行号或侧别不可靠，已停止定位。');
        if (lines.length >= 400 || content.length > budget || content.length > 1200) {
          reason = '超出单文件展示预算，余下内容未展示';
          break outer;
        }
        budget -= content.length;
        const text = clean(content, 1200);
        if (text !== content.replaceAll('\t', ' ')) reason ||= '差异中包含未展示的控制字符或敏感内容';
        if (kind === 'add') additions++;
        if (kind === 'delete') deletions++;
        lines.push({ kind, left, right, text, hunkStart: item === h.lines[0] });
      }
    }
  }
  if (!lines.length) reason ||= '没有可核实的差异行';
  if (additions !== data.additions || deletions !== data.deletions) reason ||= '变更行数不完整';
  return { status, lines, reason, baseChanged: data.base_changed === true, scope: '仅差异片段，不是完整文件' };
}

export async function review(client, ref, { revisionId, from, fileId } = {}) {
  const p = await client.head(ref);
  if ((revisionId !== undefined && revisionId !== p.revisionId) || (ref.revisionId && ref.revisionId !== p.revisionId)
      || (ref.digest && ref.digest !== p.digest)) throw new Problem(change);
  if (fileId !== undefined && (!positive(fileId) || !positive(revisionId))) throw new Problem('先查文件清单，传入其 revisionId 和 fileId。');
  const versions = await client.versions(p);
  const older = versions.filter(v => v.rev < p.rev).map(v => v.rev);
  if (from !== undefined && !older.includes(from)) throw new Problem('请选择该 PR 已核实的旧版序号。');
  const current = await client.filesAt(p, p);
  const previous = from ? await client.filesAt(p, versions.find(v => v.rev === from)) : [];
  // Do not request the unfiltered interdiff directory: permissions can differ on the two sides.
  const listing = compareFiles(current, previous);
  const result = { ...p, identity: client.identity, older, from, left: from ? `旧版 R${from}` : `R${p.rev} 的基线`,
    right: `快照 R${p.rev}`, ...listing };
  if (fileId !== undefined) {
    const file = listing.files.find(f => f.fileId === fileId);
    if (!file) throw new Problem('文件不可见或不属于本次对比，已停止。');
    result.file = file;
    result.diff = excerpt(await client.diffAt(p, file, from));
  }
  const after = await client.head(ref);
  if (p.revisionId !== after.revisionId || p.digest !== after.digest || p.rev !== after.rev) throw new Problem(change);
  return result;
}

// In-memory only. Nothing in the notebook is permission to publish. Interdiff has no valid baseline anchors.
export class Notebook {
  #pages = new Map();
  clear() { this.#pages.clear(); }
  #page(client, p) {
    if (!client.sessionKey || client.identity !== p.identity) throw new Problem('身份失效，请重新打开。');
    const key = JSON.stringify([client.sessionKey, p.id, p.revisionId, p.digest]);
    if (!this.#pages.has(key)) this.#pages.set(key, { marks: new Map(), drafts: new Map() });
    return this.#pages.get(key);
  }
  describe(client, p) {
    const { marks, drafts } = this.#page(client, p);
    const files = p.files.map(f => ({ ...f, coverage: order[p.from ? 0 : marks.get(markKey(f)) || 0] }));
    const coverage = { reviewed: 0, partial: 0, unreviewed: p.restricted, restricted: p.restricted };
    for (const f of files) {
      if (f.coverage === order[2]) coverage.reviewed++;
      else if (f.coverage === order[1]) coverage.partial++;
      else coverage.unreviewed++;
    }
    const visible = new Map(files.map(f => [f.fileId, f.path]));
    const notes = p.from ? [] : [...drafts.values()].filter(d => visible.get(d.fileId) === d.path);
    return { files, coverage, notes };
  }
  mark(client, p) {
    if (p.from || !p.diff?.lines.length) throw new Problem('只能标记已核对的本版基线差异。');
    const { marks } = this.#page(client, p);
    const max = p.diff.reason ? 1 : 2;
    const key = markKey(p.file);
    marks.set(key, ((marks.get(key) || 0) + 1) % (max + 1));
  }
  save(client, p, side, line, body, { suggested = false } = {}) {
    if (p.from || !['LEFT', 'RIGHT'].includes(side) || !positive(line) || !p.diff?.lines.some(l => (side === 'LEFT' ? l.left : l.right) === line)) {
      throw new Problem('请回到本版基线差异，重新核对行号与侧别。');
    }
    const { drafts } = this.#page(client, p);
    const { fileId, path } = p.file;
    const key = `${fileId}:${side}:${line}`;
    const old = drafts.get(key);
    if (suggested && old) throw new Problem('此位置已有拟稿，请在面板手动编辑，不覆盖。');
    if (typeof body !== 'string' || !body.trim() || body.length > 4000 || /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(body)) {
      throw new Problem('正文应为 1～4000 字且不含终端控制字符。');
    }
    const note = { fileId, path, side, line, body, selected: old?.selected ?? false };
    drafts.set(key, note);
    return note;
  }
}

export async function reviewResult(client, ref, options, book) {
  const { view, fileId, revisionId, from, offset = 0 } = options;
  if (!ref || !['files', 'diff'].includes(view)) throw new Problem('请指定 PR 和查询方式。');
  if (view === 'diff' && !positive(fileId)) throw new Problem('请传入文件清单里的 fileId。');
  if (view === 'files' && fileId !== undefined) throw new Problem('files 查询不接受 fileId。');
  if (!Number.isSafeInteger(offset) || offset < 0 || (offset && (view !== 'files' || !positive(revisionId)))) {
    throw new Problem('翻页须指定清单中的 revisionId 和有效 offset。');
  }
  const p = await review(client, ref, { fileId, revisionId, from });
  const { files, coverage } = book.describe(client, p);
  const next = offset + 60;
  return { ...p, view, coverage, coverageBasis: from ? '两版对比不计入基线审查' : '本地显式标记，读取不等于已审',
    files: view === 'files' ? files.slice(offset, next) : undefined,
    nextOffset: view === 'files' && files.length > next ? next : undefined, checkedAt: Date.now() };
}
