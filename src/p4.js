import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { devNull } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { clean, Problem } from './api.js';

const execute = promisify(execFile);
const maxFile = 4 * 1024 * 1024;
const maxFiles = 100;
const fail = why => { throw new Problem(why); };
const check = (ok, reason) => { if (!ok) fail(reason); };
const positive = n => /^[1-9]\d*$/.test(String(n)) && Number.isSafeInteger(Number(n));
const simple = s => typeof s === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_.@-]*$/u.test(s);
const label = s => typeof s === 'string' && s && clean(s, 2048) === s && !s.includes('\ufffd');
const identityError = 'P4 身份、Client 或 Stream 与当前目录不符，已停止。';
const drift = '核对期间工作区或搁置发生变化，请重新选择 CL。';
const hash = (bytes, algorithm = 'sha256') => createHash(algorithm).update(bytes).digest('hex');
const one = rows => {
  check(rows.length === 1, 'P4 结果缺失或不唯一，无法核实。');
  return rows[0];
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function inside(root, path) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

// Do not search the current project for p4.exe, or allow a model to specify executable, flags or credentials.
async function executable(cwd) {
  const name = process.platform === 'win32' ? 'p4.exe' : 'p4';
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    try {
      const file = await realpath(join(dir, name));
      if (!inside(cwd, file) && (await lstat(file)).isFile()) return file;
    } catch { /* skip missing PATH entries */ }
  }
  fail('未找到 P4 CLI。请安装 p4 并检查 PATH；远程评审不受影响。');
}

async function nativeRunner(cwd, signal) {
  check(process.env.PI_P4PR_DISABLE_P4 !== '1', '当前会话已禁用本机 P4 访问。');
  const program = await executable(cwd);
  return async (args, raw) => {
    try {
      const { stdout, stderr } = await execute(program, args, { cwd, windowsHide: true, shell: false,
        signal, timeout: 15000, maxBuffer: raw ? maxFile : 8 * 1024 * 1024, encoding: 'buffer',
        env: { ...process.env, P4ALIASES: devNull, P4DIFF: '' } });
      check(!stderr.length, 'P4 返回了额外诊断，无法确认结果。');
      return stdout;
    } catch (e) {
      if (e instanceof Problem) throw e;
      if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') fail('P4 输出超过预览大小限制。');
      fail(signal?.aborted ? '已取消 CL 查询。' : 'P4 读取失败，请检查登录、工作区映射、CLI 版本或网络。');
    }
  };
}

function parseRows(bytes) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
    if (!text) return [];
    const rows = text.split(/\r?\n/).map(line => JSON.parse(line));
    check(rows.every(row => row && typeof row === 'object' && !Array.isArray(row) && !row.severity && !row.generic
      && !['error', 'info', 'warning'].includes(row.code)), 'P4 返回错误或非结构化提示，不能当作空结果。');
    return rows;
  } catch (e) {
    if (e instanceof Problem) throw e;
    fail('无法解析 P4 的标记 JSON，请核对 CLI 与字符集。');
  }
}

function directoryMatch(root, cwd) {
  return label(root) && isAbsolute(root) && inside(resolve(root), cwd);
}

function assertPath(path, prefix) {
  check(label(path) && path.startsWith(`${prefix}/`) && !/[\\#@*%:]|\.\.\.|\/(?:\.{1,2})?(?:\/|$)/.test(path.slice(1)),
    '路径不属于当前 Stream 或含不支持的 P4 文件规格字符。');
  protect(path);
}

function protect(path) {
  check(!/(?:^|\/)(?:\.(?:git|ssh|aws|gnupg)(?:\/|$)|(?:\.env(?:\..*)?|\.p4(?:config|tickets|trust|aliases)|\.npmrc|session\.json|id_(?:rsa|ed25519)|[^/]+\.(?:pem|pfx|key))$)/i.test(path),
    'CL 中包含可能存放凭据的文件，已停止读取内容。');
}

export function clNumber(n) {
  if (!positive(n)) fail('请选择编号 Pending CL。Default 请先自行整理，不会自动移动文件。');
  return Number(n);
}

function fileSet(desc, identity, cl, shelf, submitted = false) {
  if (submitted) check(desc.status === 'submitted' && Number(desc.change) === cl, '合入 CL 尚未证实为已提交。');
  else check(desc.status === 'pending' && Number(desc.change) === cl && desc.user === identity.user
    && desc.client === identity.client, 'CL 不是当前工作区本人持有的 Pending CL。');
  check(!Object.keys(desc).some(k => /^(stream|job)\d*$/i.test(k)), '包含 Stream 规格或 Job，不能可靠预览。');
  const names = Object.keys(desc).filter(k => /^depotFile\d+$/.test(k));
  check(names.length <= maxFiles, `单个版本最多核对 ${maxFiles} 个文件，未生成部分清单。`);
  const files = names.map((_, i) => {
    const path = desc[`depotFile${i}`], action = desc[`action${i}`], type = desc[`type${i}`];
    assertPath(path, identity.stream);
    check(['edit', 'add', 'delete'].includes(action) && /^(?:text|binary|utf8)(?:\+[xl]+)?$/.test(type),
      '仅支持普通 text、utf8、binary 的 edit/add/delete；移动、集成或转换类型需人工核对。');
    const digest = shelf && action !== 'delete' ? desc[`digest${i}`] : undefined;
    if (shelf && action !== 'delete') check(/^[a-f\d]{32}$/i.test(digest), '缺少可靠的搁置文件摘要。');
    const rev = submitted ? Number(desc[`rev${i}`]) : undefined;
    if (submitted) check(positive(rev), '合入文件版本不明。');
    return { path, action, type, digest: digest?.toLowerCase(), rev };
  });
  check(new Set(files.map(f => f.path)).size === files.length, 'CL 文件清单存在重复路径。');
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

async function diskFile(identity, where, file) {
  const { root, client, lineEnd: endings } = identity, { path } = where;
  check(directoryMatch(root, path) && relative(root, path), '映射超出工作区，已停止。');
  const rel = relative(root, path);
  const local = rel.split(sep).join('/');
  check(where.clientFile === `//${client}/${local}`, '本机路径与 Client 映射不一致。');
  protect(local);
  check(!rel.split(sep).some(part => /[:\x00-\x1f]/.test(part)), '映射路径异常。');
  let stat;
  try { stat = await lstat(path); }
  catch (error) {
    if (error.code === 'ENOENT' && file.action === 'delete') return null;
    fail('磁盘文件缺失或不可读，无法比较。');
  }
  check(file.action !== 'delete', '打开删除的路径仍有本地文件，无法核实删除。');
  check(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= maxFile && relative(path, await realpath(path)) === '',
    '映射含链接、非普通文件或文件超过 4 MiB，已停止。');
  const fd = await open(path, 'r');
  try {
    const stable = s => s.isFile() && s.dev === stat.dev && s.ino === stat.ino && s.size === stat.size
      && s.mtimeMs === stat.mtimeMs && s.ctimeMs === stat.ctimeMs;
    check(stable(await fd.stat()), drift);
    const bytes = await fd.readFile();
    check(bytes.length === stat.size && stable(await fd.stat()) && stable(await lstat(path)), drift);
    if (file.type.startsWith('binary')) return bytes;
    const style = endings === 'local' ? (process.platform === 'win32' ? 'win' : 'unix') : endings;
    check(['win', 'unix', 'share'].includes(style), '不支持当前 Client 的换行配置。');
    if (style === 'unix') return bytes;
    return Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
  } finally { await fd.close(); }
}

export async function workspace(cwd, { signal, select, run } = {}) {
  check(cwd && isAbsolute(cwd), identityError);
  const dir = await realpath(cwd);
  const invoke = run || await nativeRunner(dir, signal);
  const raw = async (args, print = false) => {
    if (signal?.aborted) fail('已取消 CL 查询。');
    const bytes = await invoke(print ? args : ['-ztag', '-Mj', ...args], print);
    if (signal?.aborted) fail('已取消 CL 查询。');
    check(Buffer.isBuffer(bytes) && (!print || bytes.length <= maxFile), 'P4 读取失败或超过预览限制。');
    return bytes;
  };
  const tagged = async (...args) => parseRows(await raw(args));
  const info = one(await tagged('info'));
  check(simple(info.userName) && label(info.serverAddress) && label(info.clientHost) && (!info.ServerID || label(info.ServerID)), identityError);
  const candidates = (await tagged('clients', '-u', info.userName)).filter(c => directoryMatch(c.Root, dir)
    && simple(c.client) && (!c.Owner || c.Owner === info.userName) && (!c.Host || c.Host.toLowerCase() === info.clientHost.toLowerCase()));
  check(candidates.length, '当前目录没有匹配的本人 P4 Client，请检查路径、Host 和账号。');
  let chosen = candidates[0];
  if (candidates.length > 1) {
    check(select, '当前目录有多个 P4 Client，请在本地终端选择。');
    const names = candidates.map(c => `${c.client} · ${c.Root}`);
    chosen = candidates[names.indexOf(await select('选择本次只读核对的工作区', names))];
    check(chosen, '已取消选择工作区。');
  }
  const client = chosen.client;
  const command = (...args) => tagged('-c', client, ...args);
  const inspectClient = async () => {
    const here = one(await command('info'));
    const spec = one(await command('client', '-o', client));
    check(here.clientName === client && here.userName === info.userName && here.ServerID === info.ServerID
      && here.serverAddress === info.serverAddress && here.clientHost === info.clientHost && spec.Owner === info.userName
      && spec.Client === client && (spec.Host ? spec.Host.toLowerCase() === info.clientHost.toLowerCase() : client === info.clientName)
      && directoryMatch(spec.Root, dir) && relative(spec.Root, chosen.Root) === '' && relative(spec.Root, await realpath(spec.Root)) === ''
      && label(spec.Stream) && /^\/\/[^/]+\/.+/.test(spec.Stream), identityError);
    const mapping = one(await command('where', join(dir, '...')));
    check(!('unmap' in mapping) && mapping.clientFile?.startsWith(`//${client}/`) && mapping.depotFile?.startsWith(`${spec.Stream}/`)
      && mapping.path && relative(mapping.path, join(dir, '...')) === '', identityError);
    return { server: info.serverAddress, serverId: info.ServerID, user: here.userName, client,
      root: resolve(spec.Root), stream: spec.Stream, lineEnd: spec.LineEnd, mapping: mapping.depotFile };
  };
  const identity = await inspectClient();
  const verify = async () => check(same(identity, await inspectClient()), drift);
  async function list() {
    const changes = async status => {
      const rows = await command('changes', '-l', '-s', status, '-u', identity.user, '-c', client);
      check(rows.every(c => c.user && c.client && (positive(c.change) || c.change === 'default')
        && (c.status === 'pending' || (status === 'shelved' && c.status === 'shelved'))), 'CL 清单缺失编号、状态或归属。');
      return rows.filter(c => c.user === identity.user && c.client === client && positive(c.change));
    };
    const pending = await changes('pending');
    const shelves = new Set((await changes('shelved')).map(c => Number(c.change)));
    const items = pending.filter(c => c.status === 'pending').map(c => ({ cl: Number(c.change),
      description: clean(c.desc, 600), shelved: shelves.has(Number(c.change)) }));
    check(new Set(items.map(c => c.cl)).size === items.length, 'Pending CL 清单不唯一。');
    await verify();
    return { identity, items };
  }
  async function inspect(number) {
    const cl = clNumber(number), key = String(cl);
    const metadata = async () => {
      const item = (await list()).items.find(c => c.cl === cl);
      check(item, '未找到当前工作区本人的编号 Pending CL。');
      const desc = one(await command('describe', '-s', key));
      const local = fileSet(desc, identity, cl, false);
      check(item.shelved || !('shelved' in desc), '搁置标记与清单不符，请刷新。');
      const shelf = item.shelved ? fileSet(one(await command('describe', '-S', '-s', key)), identity, cl, true) : [];
      check(!item.shelved || shelf.length, '存在搁置标记但内容不可见，无法比较。');
      check(local.length || shelf.length, '该 CL 没有可预览的文件。');
      return { local, shelf, description: clean(desc.desc, 1200), descriptionId: hash(String(desc.desc ?? '')) };
    };
    const first = await metadata();
    // Compare Perforce's canonical (Unix) print bytes; never let the server choose a local output path.
    let total = 0;
    const capture = async (files, shelf, repeat = false) => {
      const snapshot = [];
      for (const f of files) {
        const args = shelf ? ['-Ol', '-Rs', '-e', key] : [];
        const rows = await command('fstat', ...args, f.path);
        const row = one(rows.filter(r => r.depotFile === f.path));
        check(row.action === f.action && row.type === f.type && [undefined, '0', 0].includes(row.unresolved)
          && (!row.actionOwner || row.actionOwner === identity.user), '文件动作、类型、归属或冲突状态无法核实。');
        if (!shelf) check('isMapped' in row && Number(row.change) === cl && [undefined, '0', 0].includes(row.resolved), '打开文件不属于所选 CL 或包含集成记录。');
        if (shelf && row.change != null) check(Number(row.change) === cl, '搁置归属不符。');
        const base = f.action === 'add' ? 0 : Number(row.workRev);
        check(f.action === 'add' || positive(base), '缺少文件打开基线，不能用仓库最新版本替代。');
        let bytes = null;
        if (shelf) {
          if (f.action !== 'delete' && !repeat) {
            bytes = await raw(['-c', client, 'print', '-q', '-L', 'unix', `${f.path}@=${key}`], true);
            check(hash(bytes, 'md5') === f.digest, '搁置内容与摘要不一致，请核对编码或是否发生了重新搁置。');
          }
        } else {
          const where = one(await command('where', f.path));
          check(where.depotFile === f.path && where.clientFile?.startsWith(`//${client}/`) && !('unmap' in where), '文件映射不唯一或被排除。');
          bytes = await diskFile(identity, where, f);
        }
        if (!repeat) {
          total += bytes?.length || 0;
          check(total <= 24 * 1024 * 1024, '内容超过 24 MiB，未生成部分预览。');
        }
        snapshot.push({ ...f, base, bytes, sha: bytes && hash(bytes) });
      }
      return snapshot;
    };
    const local = await capture(first.local, false), shelf = await capture(first.shelf, true);
    const seal = async () => {
      check(same(first, await metadata()), drift);
      const opened = await capture(first.local, false, true), shelved = await capture(first.shelf, true, true);
      check(local.every((f,i) => f.sha === opened[i].sha && f.base === opened[i].base)
        && shelf.every((f,i) => f.base === shelved[i].base), drift);
      await verify();
    };
    const baseline = async file => {
      if (!file.base) return null;
      return raw(['-c', client, 'print', '-q', '-L', 'unix', `${file.path}#${file.base}`], true);
    };
    return { identity, cl, description: first.description, descriptionId: first.descriptionId, local, shelf, baseline, seal };
  }
  async function firstShelf(number, files) {
    check(process.env.PI_P4PR_SHELVE_WRITES === '1', '本机首次搁置开关未启用。');
    const cl = clNumber(number);
    check(files.length && files.length <= maxFiles, '搁置范围为空或超限。');
    for (const file of files) assertPath(file, identity.stream);
    await verify();
    // No -f or -r: never replace an existing file as a side effect of an initial shelf.
    await command('shelve', '-Af', '-c', String(cl), ...files);
  }
  async function submitted(number) {
    const cl = clNumber(number);
    const desc = one(await command('describe', '-s', String(cl)));
    const files = fileSet(desc, identity, cl, true, true);
    for (const file of files) {
      file.sha = null;
      if (file.action === 'delete') continue;
      const content = await raw(['-c', client, 'print', '-q', '-L', 'unix', `${file.path}#${file.rev}`], true);
      check(hash(content, 'md5') === file.digest, '合入文件内容无法核实。');
      file.sha = hash(content);
    }
    await verify();
    return files;
  }
  return { identity, list, inspect, submitted, firstShelf, canShelve: process.env.PI_P4PR_SHELVE_WRITES === '1' };
}
