import { createHash } from 'node:crypto';
import { clean, Problem } from './api.js';
import { clNumber } from './p4.js';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const secret = /(?:\b(?:password|secret|token|api[_-]?key|P4PASSWD|authorization)\b["']?\s*[:=]|\bBearer\s+|p4pr_pat_|-----BEGIN [^\n]*PRIVATE KEY-----)/i;
const safeLine = s => secret.test(s) ? '[可能含敏感信息，已隐藏此行]' : clean(s, 600);
const facts = f => [f.path, f.action, f.type, f.base, f.sha];

export function inventory(files) {
  if (!files.length || new Set(files.map(f => f.path)).size !== files.length || files.some(f => !f.path)) {
    throw new Problem('文件不可见、重复或数量不完整，不能判断内容。');
  }
  return digest(files.map(facts).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function compare(local, shelf) {
  const active = new Map(local.map(f => [f.path, f]));
  const stored = new Map(shelf.map(f => [f.path, f]));
  const differences = [];
  for (const path of new Set([...active.keys(), ...stored.keys()])) {
    const a = active.get(path), b = stored.get(path);
    const changes = [];
    if (!a) changes.push('仅搁置');
    else if (!b) changes.push('仅工作区');
    else {
      if (a.action !== b.action) changes.push('动作变化');
      if (a.type !== b.type) changes.push('类型变化');
      if (a.base !== b.base) changes.push('基线变化');
      if (a.sha !== b.sha) changes.push('内容变化');
    }
    if (changes.length) differences.push({ path, local: a?.action, shelf: b?.action, changes });
  }
  return { state: !shelf.length ? 'unshelved' : differences.length ? 'different' : 'same', differences };
}

function textLines(bytes) {
  if (!bytes?.length) return [];
  if (bytes.length > 512 * 1024 || bytes.includes(0)) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.includes('-----BEGIN ') && text.includes('PRIVATE KEY-----')) return null;
    return text.match(/[^\n]*\n|[^\n]+$/g) || [];
  } catch { return null; }
}

// Bounded line alignment. Skip large interiors rather than inventing a diff or invoking the user's P4DIFF.
function changes(before, after, budget) {
  let i = 0, stopA = before.length, stopB = after.length;
  while (i < stopA && i < stopB && before[i] === after[i]) i++;
  while (stopA > i && stopB > i && before[stopA - 1] === after[stopB - 1]) { stopA--; stopB--; }
  const start = i, n = stopA - start, m = stopB - start, width = m + 1;
  if (n * m > 1000000) return { reason: '差异过大，未展开变更行' };
  const lcs = new Uint32Array((n + 1) * width);
  for (let a = n - 1; a >= 0; a--) {
    for (let b = m - 1; b >= 0; b--) {
      const pos = a * width + b;
      lcs[pos] = before[start + a] === after[start + b] ? 1 + lcs[pos + width + 1]
        : Math.max(lcs[pos + width], lcs[pos + 1]);
    }
  }
  const lines = [];
  let j = start, reason;
  while (i < stopA || j < stopB) {
    if (i < stopA && j < stopB && before[i] === after[j]) { i++; j++; continue; }
    if (budget.remaining <= 0 || lines.length >= 150) { reason = '只展示了部分变更行'; break; }
    const pos = (i - start) * width + (j - start);
    const remove = j === stopB || (i < stopA && lcs[pos + width] >= lcs[pos + 1]);
    const raw = remove ? before[i++] : after[j++];
    const value = raw.replace(/\n$/, '');
    const text = safeLine(value);
    if (value !== text && value.replaceAll('\t', ' ') !== text) reason = '含脱敏、控制字符或截断的行';
    const line = `${remove ? '-' : '+'}${remove ? i : j} ${text}${raw.endsWith('\n') ? '' : ' ⟨行尾无换行⟩'}`;
    lines.push(line);
    budget.remaining -= line.length + 4;
  }
  return { added: m - lcs[0], removed: n - lcs[0], lines, reason };
}

async function evidence(snapshot, file, budget) {
  const { path, action, type, base } = file;
  const result = { path, action, type, base };
  if (type.startsWith('binary')) return { ...result, reason: '二进制文件，只核对范围和摘要' };
  if (budget.remaining <= 0) return { ...result, reason: '超过本次展示预算' };
  const left = textLines(await snapshot.baseline(file)), right = textLines(file.bytes);
  if (!left || !right) return { ...result, reason: '非 UTF-8、安全限制或超过文本大小限制' };
  return { ...result, ...changes(left, right, budget) };
}

export const states = { unshelved: '未搁置', same: '工作区与搁置一致', different: '工作区与搁置不同' };
export const sources = { local: '工作区', shelf: '原搁置' };

export async function previewCL(work, number, { source, select } = {}) {
  const s = await work.inspect(clNumber(number));
  const comparison = compare(s.local, s.shelf);
  const choices = ['shelf', 'local'].filter(k => s[k].length);
  if (!source && choices.length > 1 && comparison.state === 'different') {
    const names = choices.map(k => `${sources[k]} · ${s[k].length} 个文件`);
    if (!select) throw new Problem('工作区和搁置不同，请明确选择 source: shelf（原搁置）或 local（工作区）。');
    source = choices[names.indexOf(await select(`CL ${s.cl} · ${comparison.differences.length} 项差异，选择拟稿依据`, names, comparison.differences))];
    if (!source) throw new Problem('已取消选择提审依据。');
  }
  source ??= choices[0];
  if (!choices.includes(source)) throw new Problem('所选版本没有可用内容，未改用其他版本。');
  const budget = { remaining: 20000 }, files = [];
  for (const f of s[source]) files.push(await evidence(s, f, budget));
  await s.seal();
  const description = safeLine(s.description.trim());
  const snapshotId = digest([s.identity, s.cl, source, s.descriptionId, s.local.map(facts), s.shelf.map(facts)]);
  const scope = source === 'shelf' ? '仅原搁置；未搁置的工作区变化不进入本次拟稿。'
    : !s.shelf.length ? '仅工作区；尚未搁置。' : comparison.state === 'same' ? '工作区与原搁置一致。' : '仅工作区；需要另行核对并授权覆盖旧搁置。';
  const summary = ['add', 'edit', 'delete'].map(action => [action, files.filter(f => f.action === action).length])
    .filter(([,n]) => n).map(([a,n]) => `${{ add: '新增', edit: '编辑', delete: '删除' }[a]} ${n}`).join('、');
  const warnings = files.filter(f => f.reason).length;
  const title = `CL ${s.cl}：${summary}`;
  const body = [`变更依据：CL ${s.cl} · ${sources[source]} · ${s.identity.stream}`,
    '修改原因：待核对。', `修改内容：${summary}。`, ...files.map(f => `- ${f.action} ${f.path}${f.lines ? ` (+${f.added} / -${f.removed})` : ''}`),
    '验证情况：未验证，未运行测试。', `风险影响：待核对。${warnings ? `${warnings} 个文件没有完整的文本差异。` : ''}`].join('\n');
  return { identity: s.identity, cl: s.cl, source, ...comparison, scope, files, snapshotId, description,
    contentId: inventory(s[source]),
    draft: { title, body }, status: '本地预览，不含远程 PR 关联判断，未执行搁置或提审。' };
}

export function proposal(preview, input) {
  if (input.snapshotId !== preview.snapshotId) throw new Problem('CL、工作区或搁置内容已变化，请按新快照重新拟稿。');
  const { title, body } = input;
  if (typeof title !== 'string' || typeof body !== 'string' || !title.trim() || !body.trim() || title.length > 160
      || body.length > 12000 || clean(title) !== title || body.split('\n').some(s => clean(s, 12000) !== s)
      || secret.test(title) || secret.test(body)) throw new Problem('请核对标题与描述，避免凭据、超长内容和终端控制字符。');
  return { title, body };
}

export async function sourceLinks(work, number, getClient) {
  const cl = clNumber(number);
  const verify = async () => {
    const { items } = await work.list();
    if (!items.some(row => row.cl === cl)) throw new Problem('该 CL 不在本人当前工作区的 Pending 列表中。');
  };
  await verify();
  const client = await getClient();
  const links = await client.sourceHistory(work.identity, cl);
  await verify();
  return links;
}

export async function authorQuery(work, input, drafts, signal) {
  if (input.view === 'list') {
    const { identity, items } = await work.list();
    return { identity, items: items.map(item => ({ ...item, description: safeLine(item.description) })),
      note: '仅列本人编号 Pending CL；Default 需先整理。关联 PR 尚未核实。' };
  }
  if (!['preview', 'propose'].includes(input.view)) throw new Problem('未知 CL 查询。');
  const preview = await previewCL(work, input.cl, { source: input.source });
  if (input.view === 'preview') return preview;
  if (signal?.aborted) throw new Problem('操作已取消。');
  const text = proposal(preview, input);
  if (drafts.has(preview.snapshotId)) throw new Problem('该版本已保存本地拟稿，请在面板编辑，不能自动覆盖。');
  drafts.set(preview.snapshotId, text);
  return { cl: preview.cl, source: preview.source, message: `仅保存本次会话的提审建议。请在 /p4pr cl ${preview.cl} 核对，尚未搁置或提审。` };
}
