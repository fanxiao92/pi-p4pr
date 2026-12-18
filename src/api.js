import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';

export class Problem extends Error {
  constructor(message, status, retry = 0) {
    super(message);
    this.status = status;
    this.retry = retry;
  }
}

export function explain(error) {
  return error instanceof Problem ? error.message : '查询未完成，请检查网络或接口版本。';
}

// Only display selected fields. Never display a server error body, request headers or a raw exception.
export function clean(value, limit = 300) {
  return String(value ?? '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/(?:Bearer\s+|p4pr_pat_)[^\s"']+/gi, '[已隐藏]').slice(0, limit);
}
function check(ok, message = '接口响应不完整，不能确认结果。') {
  if (!ok) throw new Problem(message);
}
function id(n) {
  check(Number.isSafeInteger(n) && n > 0, '缺少有效的对象 ID。');
  return n;
}
function rows(value) {
  check(Array.isArray(value));
  return value;
}
function parseUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Problem('站点或 PR URL 无效。'); }
  check(!u.username && !u.password && (u.protocol === 'https:' ||
    (u.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname))),
  '仅允许 HTTPS 或本机回环地址，不接受含凭据的 URL。');
  return u;
}

export async function profiles(env = process.env) {
  const config = process.platform === 'win32' ? env.APPDATA : process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support') : env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const paths = env.PI_P4PR_SESSION_FILES !== undefined ? env.PI_P4PR_SESSION_FILES.split(delimiter)
    : config ? [join(config, 'p4pr', 'session.json')] : [];
  const result = [];
  for (const path of new Set(paths)) {
    if (!path) continue;
    check(isAbsolute(path), '会话文件必须指定绝对路径。');
    let data;
    try { data = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')); }
    catch (error) {
      if (error.code === 'ENOENT' && env.PI_P4PR_SESSION_FILES === undefined) continue;
      throw new Problem('无法读取 P4PR 会话文件，请检查配置或重新登录。');
    }
    const u = parseUrl(data?.server_url);
    check(u.pathname === '/' && !u.search && !u.hash, 'P4PR 站点必须为不含路径和参数的服务地址。');
    check(typeof data.token === 'string' && /^[!-~]+$/.test(data.token) && typeof data.p4_user === 'string'
      && data.p4_user && clean(data.p4_user) === data.p4_user, '会话不完整，请重新执行 p4pr auth login。');
    result.push({ origin: u.origin, user: data.p4_user, token: data.token });
  }
  check(result.length, '未找到 P4PR 登录态。请在本机执行 p4pr auth login；不要在聊天中粘贴令牌。');
  return result;
}

// URLs select an existing identity, never a network destination. A bare number is deliberately ambiguous.
export function targetOf(input = '') {
  const text = input.trim();
  if (!text) return {};
  const byId = /^id:([1-9]\d*)$/i.exec(text);
  if (byId) return { pr: id(Number(byId[1])) };
  const byNumber = /^(?:([1-9]\d*))?#([1-9]\d*)$/.exec(text);
  if (byNumber) return { stream: byNumber[1] && id(Number(byNumber[1])), number: id(Number(byNumber[2])) };
  if (/^https?:\/\//i.test(text)) {
    const url = parseUrl(text);
    const m = /^\/streams\/([1-9]\d*)\/prs\/([1-9]\d*)\/?$/.exec(url.pathname);
    if (m) return { origin: url.origin, stream: id(Number(m[1])), pr: id(Number(m[2])) };
  }
  throw new Problem('请用 #流内编号、流ID#编号、id:全局ID 或 /streams/…/prs/… 形式的完整 PR 链接。');
}

export async function selectProfile(candidates, target, select) {
  const matching = candidates.filter(p => !target.origin || p.origin === target.origin);
  check(matching.length, '链接与已配置站点不匹配，请在目标站点单独登录。');
  if (matching.length === 1) return matching[0];
  check(select, '有多个账号，请在本地 Pi 中选择身份。');
  const options = matching.map((p, i) => `${i+1}. ${p.origin} · ${p.user}`);
  const choice = await select('选择本次使用的 P4PR 身份', options);
  check(options.includes(choice), '已取消选择身份。');
  return matching[options.indexOf(choice)];
}

const reasons = new Map([
  ['codeowner_approval_needed', '需要你作为负责人批准'], ['rereview_after_veto', '要求修改后已有新版本，待复审'],
  ['thread_replied_by_other', '你的讨论有新回复'], ['thread_resolved_by_other', '请核对已解决的讨论'],
  ['tier1_approval_needed', '待补充批准'],
]);
function summary(p, stream) {
  check(p.stream_id === stream.id && typeof p.title === 'string' && typeof p.author_user === 'string');
  return { id: id(p.id), number: id(p.pr_number), streamId: id(stream.id), stream: clean(stream.stream_path),
    title: clean(p.title), author: clean(p.author_user), revisionId: id(p.head_revision_id),
    state: p.state === 'open' && p.is_draft ? 'draft' : clean(p.state), cl: p.source_cl ? id(p.source_cl) : undefined };
}

function waitSeconds(header) {
  if (!header) return 0;
  if (/^\d+$/.test(header)) return Number(header);
  return Math.max(0, Math.ceil((Date.parse(header) - Date.now()) / 1000)) || 0;
}

export class Client {
  #token;
  #cache;
  #signal;
  #request;
  #env;
  #reviewStreams = new Set();
  #prStreams = new Set();
  constructor(profile, { cache = new Map(), signal, request = fetch, env = process.env } = {}) {
    const u = parseUrl(profile.origin);
    check(u.origin === profile.origin && profile.user && profile.token, '会话配置异常。');
    this.origin = u.origin;
    this.user = profile.user;
    this.identity = `${this.origin} · ${this.user}`;
    this.#token = profile.token;
    this.#signal = signal;
    this.#cache = cache;
    this.#request = request;
    this.#env = env;
  }

  #get(path, etag) { return this.#json(path, { etag }); }

  async #json(path, { etag, body, method }) {
    check(path === '/auth/me' || this.sessionKey, '请先验证身份。');
    const timeout = AbortSignal.timeout(12000);
    const signal = this.#signal ? AbortSignal.any([this.#signal, timeout]) : timeout;
    let response;
    try {
      const headers = { Accept: 'application/json', Authorization: `Bearer ${this.#token}` };
      if (etag) headers['If-None-Match'] = etag;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      response = await this.#request(`${this.origin}/api/v1${path}`, {
        method: method ?? (body === undefined ? 'GET' : 'POST'), redirect: 'error', signal, headers, body: JSON.stringify(body),
      });
      const minPoll = Number(response.headers.get('x-poll-interval')) || 0;
      if (response.status === 304 && etag) return { unchanged: true, minPoll };
      if (!response.ok) {
        const code = response.status;
        if (code === 401) this.sessionKey = undefined;
        const retry = Math.max(minPoll, waitSeconds(response.headers.get('Retry-After')));
        await response.body?.cancel();
        const reason = { 401: '登录已失效，请重新执行 p4pr auth login。', 403: '访问受限，请核对账号与权限。',
          404: '目标不存在或当前身份不可见。', 429: `请求受限，请${retry ? `在 ${retry} 秒后` : '稍后'}重试。` };
        throw new Problem(reason[code] || `P4PR 查询失败（HTTP ${code}）。`, code, retry);
      }
      const data = JSON.parse(await response.text(), (_, value) => typeof value === 'string'
        ? value.replaceAll(this.#token, '[已隐藏]') : value);
      check(data && typeof data === 'object');
      return { data, etag: response.headers.get('etag'), minPoll };
    } catch (error) {
      if (error instanceof Problem) throw error;
      throw new Problem(signal.aborted ? '查询已取消或超时。' : '无法读取 P4PR 响应，请检查网络、站点或接口版本。');
    }
  }

  async verify() {
    this.sessionKey = undefined;
    const { data } = await this.#get('/auth/me');
    check(data.p4_user === this.user, '登录身份与会话不符，已停止。');
    this.#prStreams.clear();
    this.#reviewStreams.clear();
    if (data.user?.is_bot === false && data.user?.is_active === true && Array.isArray(data.scopes)
        && Array.isArray(data.memberships)) {
      const allowed = data.allowed_stream_ids ?? [];
      for (const m of data.memberships) {
        if (m.p4_user === this.user && ['contributor', 'maintainer'].includes(m.stream_role)
            && Array.isArray(allowed) && (!allowed.length || allowed.includes(m.stream_id))) {
          if (data.scopes.includes('review:write')) this.#reviewStreams.add(m.stream_id);
          if (data.scopes.includes('pr:write')) this.#prStreams.add(m.stream_id);
        }
      }
    }
    const scope = JSON.stringify([this.origin, this.user, data.scopes, data.allowed_stream_ids, data.memberships, data.user?.authz_version]);
    this.sessionKey = createHash('sha256').update(this.#token).update(scope).digest('hex');
    return this;
  }

  canDiscuss(streamId) {
    return !!this.sessionKey && !this.#signal?.aborted && this.#env.PI_P4PR_THREAD_WRITES === '1' && this.#reviewStreams.has(streamId);
  }

  canDecide(streamId) {
    return !!this.sessionKey && !this.#signal?.aborted && this.#env.PI_P4PR_VERDICT_WRITES === '1' && this.#reviewStreams.has(streamId);
  }

  async verifyForReview(key, streamId, verdict = false) {
    const allowed = () => verdict ? this.canDecide(streamId) : this.canDiscuss(streamId);
    check(this.sessionKey === key && allowed(), '当前仅可查看。请检查本机写入开关、账号和 Stream 权限。');
    const accounts = await profiles(this.#env);
    check(accounts.some(p => p.origin === this.origin && p.user === this.user && p.token === this.#token), '登录会话已变更，已停止。');
    await this.verify();
    check(this.sessionKey === key && allowed(), '身份或权限已变化，请重新打开面板。');
  }

  async verifyWrite(key, streamId, kind) {
    const enabled = () => this.sessionKey && this.sessionKey === key && !this.#signal?.aborted && this.#prStreams.has(streamId)
      && this.#env[kind === 'queue' ? 'PI_P4PR_QUEUE_WRITES' : 'PI_P4PR_AUTHOR_WRITES'] === '1';
    check(enabled(), '只读：未开启相应写入或没有目标流的 pr:write 权限。');
    const accounts = await profiles(this.#env);
    check(accounts.some(p => p.origin === this.origin && p.user === this.user && p.token === this.#token), '会话已变更。');
    await this.verify();
    check(enabled(), '身份或权限发生变化，请刷新。');
  }

  async queueJobs(p, active = false) {
    const { data } = await this.#get(`/streams/${id(p.streamId)}/merge-queue?active_only=${active}&limit=200`);
    check(data.stream_id === p.streamId && rows(data.jobs).length < 200, '队列数据不完整，不能推断目标任务状态。');
    return data.jobs.filter(j => j.pr_id === p.id).map(j => this.#job(j, p));
  }

  #job(j, p) {
    check(j?.stream_id === p.streamId && j.pr_id === p.id && typeof j.state === 'string', '合并任务与目标不符。');
    return { id: id(j.id), revisionId: id(j.revision_id), state: clean(j.state), user: clean(j.enqueued_by_user),
      digest: j.manifest_sha256, submitted: j.submitted_cl == null ? undefined : id(j.submitted_cl), failure: clean(j.failure_code) };
  }

  async job(p, number) {
    const { data } = await this.#get(`/merge-jobs/${id(number)}`);
    check(data.merge_job?.id === number, '合并任务编号不符。');
    return this.#job(data.merge_job, p);
  }

  async changeQueue(p, action) {
    check(['enqueue', 'dequeue'].includes(action));
    const { data } = await this.#json(`/prs/${id(p.id)}/merge-queue`, { method: action === 'enqueue' ? 'POST' : 'DELETE' });
    const job = this.#job(data.merge_job, p);
    check(job.revisionId === p.revisionId && (!job.digest || job.digest === p.digest));
    return job.id;
  }

  async publishedThread(prId, threadId) {
    const { data } = await this.#get(`/prs/${id(prId)}/threads`);
    const matches = rows(data.threads).filter(t => t.id === id(threadId) && t.pr_id === prId && t.is_published === true && !t.pending_review_id);
    check(matches.length === 1, '未能唯一核实已发布讨论，可能已无权限。');
    const t = matches[0];
    check(typeof t.is_resolved === 'boolean' && typeof t.is_outdated === 'boolean' && id(t.version));
    const comments = rows(t.comments).filter(c => c.is_published === true && !c.deleted_at).map(c => {
      check(c.pr_id === prId && c.thread_id === threadId && typeof c.body_markdown === 'string' && typeof c.author_user === 'string');
      return { id: id(c.id), author: c.author_user, hash: createHash('sha256').update(c.body_markdown).digest('hex'),
        edited: !!c.edited_at, version: id(c.version) };
    });
    check(comments.length && new Set(comments.map(c => c.id)).size === comments.length, '讨论证据不完整，不能确认。');
    return { id: t.id, version: t.version, resolved: t.is_resolved, outdated: t.is_outdated,
      resolvedBy: t.resolved_by_user, comments, anchor: [t.anchor_revision_id, t.anchor_logical_path, t.anchor_side, t.anchor_start_line],
      projection: [t.current_revision_id, t.current_logical_path, t.current_side, t.current_start_line] };
  }

  async submitDiscussion(op, text) {
    check(this.canDiscuss(op.streamId) && ['reply', 'resolve', 'unresolve'].includes(op.action));
    check(createHash('sha256').update(text ?? '').digest('hex') === op.bodyHash, '回复与预览内容不符。');
    const reply = op.action === 'reply';
    const { data } = await this.#json(`/threads/${id(op.threadId)}/${reply ? 'comments' : op.action}`,
      { body: reply ? { body_markdown: text, pending: false } : {} });
    if (reply) {
      const c = data.comment;
      check(c?.pr_id === op.prId && c.thread_id === op.threadId && c.author_user === this.user && c.is_published === true && c.body_markdown === text);
      return id(c.id);
    }
    const t = data.thread;
    check(t?.pr_id === op.prId && t.id === op.threadId && t.is_published === true && t.version === op.version + 1
      && t.is_resolved === (op.action === 'resolve') && (op.action !== 'resolve' || t.resolved_by_user === this.user));
    return id(t.id);
  }

  async #pages(path, key, query, validate) {
    const all = [], seen = new Set();
    const params = new URLSearchParams(query);
    for (;;) {
      const { data } = await this.#get(`${path}?${params}`);
      validate(data);
      all.push(...rows(data[key]));
      if (data.next_cursor == null) return all;
      const cursor = data.next_cursor;
      check(Number.isSafeInteger(cursor) && cursor >= 0 && !seen.has(cursor) && seen.size < 200,
        '分页游标异常或超出查询上限，列表不完整。');
      seen.add(cursor);
      params.set('cursor', String(cursor));
    }
  }

  async streams() {
    const { data } = await this.#get('/streams');
    return rows(data.streams).map(s => ({ id: id(s.id), stream_path: clean(s.stream_path) }));
  }

  async #list(stream, query) {
    const prs = await this.#pages(`/streams/${id(stream.id)}/prs`, 'pull_requests', { state: 'all', ...query },
      data => check(data.stream_id === stream.id));
    return prs.map(p => summary(p, stream));
  }

  async mine() {
    const items = [], warnings = [];
    for (const stream of await this.streams()) {
      try {
        const list = await this.#list(stream, { author: this.user });
        items.push(...list.filter(p => p.author === this.user && ['open', 'draft'].includes(p.state)));
      } catch (error) {
        if (this.#signal?.aborted || [401, 429].includes(error.status)) throw error;
        warnings.push(`${stream.stream_path}：${explain(error)}`);
      }
    }
    return { items, warnings };
  }

  async resolve(target) {
    if (target.origin) check(target.origin === this.origin, '站点不匹配。');
    if (target.pr) return [{ id: id(target.pr), streamId: target.stream }];
    check(target.number, '请指定 PR。');
    const matches = [];
    for (const stream of await this.streams()) {
      if (target.stream && target.stream !== stream.id) continue;
      const list = await this.#list(stream, {});
      matches.push(...list.filter(p => p.number === target.number));
    }
    check(matches.length, '没有找到该编号，请核对站点与 Stream。');
    return matches;
  }

  async inbox() {
    check(this.sessionKey, '请先验证身份。');
    let entry = this.#cache.get(this.identity);
    if (!entry) { entry = {}; this.#cache.set(this.identity, entry); }
    if (entry.key !== this.sessionKey) {
      entry = { key: this.sessionKey, next: entry.next };
      this.#cache.set(this.identity, entry);
    }
    if (entry.loading) return entry.loading;
    if (Date.now() < entry.next) {
      if (entry.error) throw entry.error;
      check(entry.result, '收件箱在冷却中，当前身份尚无可用快照。');
      return entry.result;
    }
    const gate = this.#cache.gate?.(this);
    const request = gate?.start(entry);
    if (gate && !request) return entry.result;
    entry.next = Date.now() + 120000;
    entry.loading = this.#loadInbox(entry);
    try { return await entry.loading; } finally { delete entry.loading; gate?.finish(request, entry); }
  }

  async #loadInbox(entry) {
    try {
      const { data, etag, unchanged, minPoll } = await this.#get('/me/review-inbox', entry.etag);
      if (!unchanged) {
        check(data.user === this.user, '收件箱与当前身份不匹配。');
        const items = rows(data.items).map(p => ({
          ...summary({ ...p, id: p.pr_id, state: 'open' }, { id: p.stream_id, stream_path: p.stream_path }),
          rev: id(p.head_rev_number), rereview: p.reasons?.includes('rereview_after_veto') || false,
          why: rows(p.reasons).map(r => reasons.get(r) || clean(r)).join('；'),
        }));
        entry.result = { items, warnings: [] };
        entry.etag = etag && !etag.includes(this.#token) ? etag : undefined;
        entry.interval = Number(data.min_poll_interval_sec) || 0;
      }
      check(entry.result);
      entry.next = Date.now() + Math.max(120, minPoll, entry.interval) * 1000;
      entry.result.checkedAt = Date.now();
      delete entry.error;
      return entry.result;
    } catch (error) {
      entry.error = error instanceof Problem ? error : new Problem('收件箱响应无效。');
      if ([401, 403].includes(entry.error.status)) { delete entry.result; delete entry.etag; }
      entry.next = Date.now() + Math.max(120, entry.error.retry) * 1000;
      throw entry.error;
    }
  }

  async head(ref) { return (await this.#readHead(ref)).head; }

  async #readHead(ref) {
    const { data } = await this.#get(`/prs/${id(ref.id)}`);
    const p = data.pull_request, rev = data.head_revision;
    check(p?.id === ref.id && (!ref.streamId || p.stream_id === ref.streamId) && (!ref.number || p.pr_number === ref.number),
      'PR 与目标站点、流或编号不符。');
    check(rev?.id === p.head_revision_id && rev.pr_id === p.id && rev.manifest_sha256 && rev.manifest_sha256 === p.head_manifest_sha256,
      'PR 头版与快照不一致，请刷新。');
    const head = { ...summary(p, { id: p.stream_id, stream_path: ref.stream || `Stream ${p.stream_id}` }),
      rev: id(rev.rev_number), digest: rev.manifest_sha256, url: `${this.origin}/streams/${p.stream_id}/prs/${p.id}` };
    if (p.state === 'merged') head.merge = { cl: p.merged_cl, revisionId: p.merged_revision_id, digest: p.merged_manifest_sha256 };
    return { head, data };
  }

  // A source_cl filter only sees the current source. Inspect the author's earlier revisions too.
  async sourceHistory(identity, cl) {
    id(cl);
    check(this.sessionKey && this.user === identity.user, 'P4PR 账号与工作区不符，请核对身份。');
    const binding = async () => {
      const { data } = await this.#get('/streams');
      const matches = rows(data.streams).filter(s => s.stream_path === identity.stream);
      const stream = matches[0];
      check(matches.length === 1 && stream.is_active === true, '当前账号的目标 Stream 不可见、未启用或不唯一。');
      const address = value => String(value || '').replace(/^(ssl|tcp):/i, '').toLowerCase();
      check((stream.p4_server_id || stream.p4_port) && (!stream.p4_server_id || stream.p4_server_id === identity.serverId)
        && (!stream.p4_port || address(stream.p4_port) === address(identity.server)), 'Stream 与 P4 服务器不匹配或缺少身份信息。');
      return { id: id(stream.id), stream_path: stream.stream_path };
    };
    const stream = await binding();
    const list = () => this.#list(stream, { author: this.user, limit: '100' });
    const all = await list();
    const changed = '核对过程中 PR 列表或头版有变化，请刷新。';
    check(all.every(p => p.author === this.user && p.cl && ['open', 'draft', 'closed', 'merged'].includes(p.state))
      && new Set(all.map(p => p.id)).size === all.length, changed);
    const candidates = [...all.filter(p => p.cl === cl), ...all.filter(p => p.cl !== cl)].slice(0, 50);
    const items = [];
    for (const ref of candidates) {
      const { head, data } = await this.#readHead(ref);
      check(data.pull_request.author_user === this.user && head.cl === ref.cl && head.revisionId === ref.revisionId
        && head.state === ref.state && data.head_revision.source_cl === head.cl && data.head_revision.stream_id === stream.id, changed);
      const history = rows(data.revisions).slice().sort((a, b) => a.rev_number - b.rev_number);
      const current = history.at(-1);
      check(history.length === head.rev && new Set(history.map(r => id(r.id))).size === history.length
        && history.every((r, i) => r.rev_number === i + 1 && r.stream_id === stream.id && r.pr_id === ref.id && id(r.source_cl))
        && current.id === head.revisionId && current.source_cl === head.cl && current.manifest_sha256 === head.digest,
        '无法核对全部历史 Revision，不能据此判断关联。');
      const matched = history.filter(r => r.source_cl === cl).map(r => r.rev_number);
      if (matched.length) items.push({ ...head, matched });
    }
    check((await binding()).id === stream.id && JSON.stringify(all) === JSON.stringify(await list()), changed);
    const status = candidates.length !== all.length ? 'partial' : items.length > 1 ? 'multiple'
      : !items.length ? 'unobserved' : ['open', 'draft'].includes(items[0].state) ? 'active' : 'historical';
    const notes = {
      partial: '历史查询达到上限，结果不完整。不能据此新建。', multiple: '有多个关联，请核对各版本并选择，不自动指定目标。',
      active: '优先核对已有 PR 的当前源 CL 和头版，不重复新建。', historical: '只发现历史关联；不可更新已关闭或合入的 PR。',
      unobserved: '可见版本中未发现关联；未排除其他记录或未完成操作，不能据此直接新建。',
    };
    return { identity: this.identity, stream: stream.stream_path, streamId: stream.id, cl, items, scanned: candidates.length,
      total: all.length, status, note: notes[status], checkedAt: Date.now() };
  }

  async authorState(p) {
    const { head, data } = await this.#readHead(p);
    const pr = data.pull_request;
    check(pr.author_user === this.user && typeof pr.body_markdown === 'string' && typeof pr.is_draft === 'boolean', '无法核对本人 PR 的状态或文案。');
    return { ...head, version: id(pr.version), textHash: createHash('sha256').update(JSON.stringify([pr.title, pr.body_markdown])).digest('hex') };
  }

  async sendAuthor(op, text) {
    const key = op.id;
    if (op.action === 'promote') {
      const { data } = await this.#json(`/prs/${id(op.prId)}`, { method: 'PATCH', body: { is_draft: false } });
      check(data.pull_request?.id === op.prId);
      return op.prId;
    }
    const create = op.action === 'create';
    check(create || op.action === 'push');
    const path = create ? `/streams/${id(op.streamId)}/prs` : `/prs/${id(op.prId)}/revisions`;
    const body = { source_cl: id(op.cl), idempotency_key: key };
    if (create) Object.assign(body, { title: text.title, body_markdown: text.body, is_draft: op.draft });
    const { data } = await this.#json(path, { body });
    const rev = create ? data.head_revision : data.revision;
    check(rev?.stream_id === op.streamId && rev.source_cl === op.cl && data.pull_request?.id === rev.pr_id
      && (create || rev.pr_id === op.prId));
    return id(rev.pr_id);
  }

  async findIntent(op) {
    const stream = { id: op.streamId, stream_path: `Stream ${op.streamId}` };
    const refs = op.prId || op.receipt ? [{ id: op.prId || op.receipt, streamId: op.streamId }]
      : await this.#list(stream, { author: this.user, limit: '100' });
    check(refs.length <= 51, '历史范围过大，无法排除其他匹配。');
    const found = [];
    for (const ref of refs) {
      const { data, head } = await this.#readHead(ref);
      check(data.pull_request.author_user === this.user);
      for (const r of rows(data.revisions)) {
        if (r.idempotency_key !== op.id) continue;
        check(r.stream_id === op.streamId && r.pr_id === head.id && r.source_cl === op.cl && /^[0-9a-f]{64}$/i.test(r.manifest_sha256));
        found.push({ head, revisionId: id(r.id), rev: id(r.rev_number), digest: r.manifest_sha256 });
      }
    }
    return found.length === 1 ? found[0] : undefined;
  }

  async ownReviews(p) {
    const { data } = await this.#get(`/prs/${id(p.id)}/reviews`);
    return rows(data.reviews).filter(r => r.pr_id === p.id && r.reviewer_user === this.user);
  }

  async approvalConditions(p) {
    const { data } = await this.#get(`/prs/${id(p.id)}/mergeability`);
    check(data.pr_id === p.id && data.head_revision_id === p.revisionId && data.head_manifest_sha256 === p.digest
      && data.pr_state === 'open' && data.is_draft === false, '合入报告与当前目标不符。');
    const groups = rows(data.required_owner_groups ?? []).filter(g => rows(g.eligible_owners ?? []).includes(this.user)
      && !rows(g.approved_by ?? []).includes(this.user)).map(g => g.group_name);
    check(groups.length && groups.every(g => typeof g === 'string' && g && g === clean(g)),
      '没有可由服务端复核的待批负责人组，不回退到无条件批准。');
    const veto_ids = rows(data.active_vetoes ?? []).filter(v => v.reviewer_user === this.user).map(v => id(v.review_id));
    return { groups, veto_ids };
  }

  async submitVerdict(op, body, conditions) {
    check(this.canDecide(op.streamId) && ['approved', 'changes_requested'].includes(op.action));
    check((op.action === 'approved') === !!conditions && createHash('sha256').update(body).digest('hex') === op.bodyHash);
    const { data } = await this.#json(`/prs/${id(op.prId)}/reviews`, { body: {
      state: op.action, revision_id: id(op.revisionId), body_markdown: body, quick_approval: conditions,
    } });
    const r = data.review;
    check(r?.pr_id === op.prId && r.reviewer_user === this.user && r.is_published === true && r.state === op.action
      && r.revision_id === op.revisionId && r.manifest_sha256 === op.manifest && r.body_markdown === body);
    return id(r.id);
  }

  async pending(p) {
    const mine = await this.ownReviews(p);
    const unpublished = mine.filter(r => r.is_published !== true || r.state === 'pending');
    if (!unpublished.length) return null;
    const r = unpublished[0];
    check(unpublished.length === 1 && r.is_published === false && r.state === 'pending' && id(r.id), '服务端草稿不唯一或状态异常。');
    check(r.revision_id === p.revisionId && r.manifest_sha256 === p.digest, '存在其他版本的服务端草稿，请在原客户端核对；不会合并或覆盖。');
    const { data } = await this.#get(`/prs/${id(p.id)}/reviews/pending`);
    const current = data.review;
    check(current?.id === r.id && current.reviewer_user === this.user && current.pr_id === p.id
      && current.revision_id === p.revisionId && current.manifest_sha256 === p.digest && current.version === r.version
      && current.is_published === false && current.state === 'pending', '草稿身份或版本已变化，请重新核对。');
    return { review: current, threads: rows(data.threads), comments: rows(data.comments) };
  }

  async versions(p) {
    const { data } = await this.#get(`/prs/${id(p.id)}/revisions`);
    const versions = rows(data.revisions).map(r => {
      check(r.pr_id === p.id && r.stream_id === p.streamId && typeof r.manifest_sha256 === 'string' && r.manifest_sha256);
      return { rev: id(r.rev_number), revisionId: id(r.id), digest: r.manifest_sha256 };
    });
    check(new Set(versions.map(r => r.rev)).size === versions.length &&
      versions.some(r => r.rev === p.rev && r.revisionId === p.revisionId && r.digest === p.digest), '版本历史不一致，请刷新。');
    return versions.sort((a, b) => b.rev - a.rev);
  }

  async filesAt(p, version, inventory = false) {
    let count;
    const files = await this.#pages(`/prs/${id(p.id)}/revisions/${id(version.rev)}/files`, 'files', {}, page => {
      const r = page.revision;
      check(r?.pr_id === p.id && r.id === version.revisionId && r.rev_number === version.rev && r.manifest_sha256 === version.digest,
        '分页时版本发生变化，请刷新后重看。');
      count ??= page.total_count;
      check(Number.isSafeInteger(count) && count >= 0 && count === page.total_count, '文件清单不完整，总量未知。');
    });
    check(files.length === count && new Set(files.map(f => f.id)).size === count, '文件清单不完整，总量未知。');
    return files.map(f => {
      check(f.revision_id === version.revisionId && typeof f.logical_path === 'string' && f.logical_path);
      const path = f.logical_path;
      // The list endpoint may include denied filenames. Only use their fingerprints to exclude matches across versions.
      const match = createHash('sha256').update(path).digest('hex');
      // The server uses `omitempty` for path_denied; require its non-optional companion for that wire format.
      const visible = f.path_denied === false || (f.path_denied === undefined && typeof f.materialization_supported === 'boolean');
      if (!visible || clean(path, 2048) !== path) return { match };
      if (inventory) {
        check(typeof f.canonical_depot_path === 'string' && f.canonical_depot_path.startsWith('//') && clean(f.canonical_depot_path, 2048) === f.canonical_depot_path
          && ['edit','add','delete'].includes(f.action) && typeof f.p4_type === 'string' && Number.isSafeInteger(f.shelf_base_rev)
          && (f.action === 'add' ? f.shelf_base_rev === 0 : f.shelf_base_rev > 0)
          && (f.action === 'delete' || /^[0-9a-f]{64}$/i.test(f.head_blob_sha256)), '不能核实远端文件内容、动作或基线。');
        return { path: f.canonical_depot_path, action: f.action, type: f.p4_type, base: f.shelf_base_rev,
          sha: f.action === 'delete' ? null : f.head_blob_sha256.toLowerCase() };
      }
      return { match, fileId: id(f.id), path, action: clean(f.action), type: clean(f.p4_type) };
    });
  }

  async diffAt(p, file, from) {
    const root = `/prs/${id(p.id)}`;
    const endpoint = from ? `/interdiff?${new URLSearchParams({ from: id(from), to: id(p.rev), path: file.path })}`
      : `/revisions/${id(p.rev)}/files/${id(file.fileId)}/diff`;
    const { data } = await this.#get(root + endpoint);
    check(data.logical_path === file.path && (!from || (data.mode === 'direct' && data.from_rev === from && data.to_rev === p.rev)),
      '差异与选定的文件或版本不一致。');
    return data;
  }

  async detail(ref) {
    const p = await this.head(ref);
    const root = `/prs/${p.id}`;
    const paths = [`${root}/mergeability`, `${root}/revisions/${p.rev}/check-runs?latest_only=true`,
      `${root}/threads`, `${root}/reviews`, `/streams/${p.streamId}/merge-queue?active_only=true`];
    const labels = ['合入条件', 'Checks', '讨论', '评审', '合并队列'];
    const warnings = [];
    const [merge, tests, threads, reviews, queue] = await Promise.all(paths.map(async (path, i) => {
      try { return (await this.#get(path)).data; }
      catch (error) {
        if (error.status === 401 || error.status === 429 || this.#signal?.aborted) throw error;
        warnings.push(`${labels[i]}：${explain(error)}`);
      }
    }));
    let annotations = [];
    if (tests && rows(tests.check_runs).some(run => ['failure', 'timed_out', 'action_required'].includes(run.conclusion))) {
      try {
        annotations = await this.#pages(`${root}/revisions/${p.rev}/annotations`, 'annotations', { latest_only: 'true' },
          page => check(page.pr_id === p.id && page.revision_id === p.revisionId));
      } catch (error) {
        if (error.status === 401 || error.status === 429 || this.#signal?.aborted) throw error;
        warnings.push(`检查位置：${explain(error)}`);
      }
    }
    const after = await this.head(ref);
    check(after.revisionId === p.revisionId && after.digest === p.digest && after.state === p.state &&
      (!merge || (merge.pr_id === p.id && merge.head_revision_id === p.revisionId && merge.head_manifest_sha256 === p.digest)) &&
      (!tests || (tests.pr_id === p.id && tests.revision_id === p.revisionId && tests.rev_number === p.rev)),
      '查询期间版本发生变化，请刷新后重看。');
    const checks = tests && rows(tests.check_runs).map(run => {
      check(run.pr_id === p.id && run.revision_id === p.revisionId && run.manifest_sha256 === p.digest);
      const locations = annotations.filter(a => a.pr_id === p.id && a.revision_id === p.revisionId && a.check_run_id === run.id)
        .map(a => ({ path: clean(a.logical_path), line: id(a.start_line), message: clean(a.message) }));
      return { name: clean(run.check_name), attempt: id(run.attempt_number), status: clean(run.status), locations,
        conclusion: clean(run.conclusion), evidence: clean(run.output_summary_md || run.output_text_excerpt || run.output_title, 1200) };
    });
    const blockers = merge && rows(merge.blockers ?? []).map(b => clean(b.message || b.code));
    if (queue) check(queue.stream_id === p.streamId);
    const jobs = queue && rows(queue.jobs).filter(j => j.pr_id === p.id).map(j => this.#job(j, p));
    const decisions = reviews && rows(reviews.reviews).filter(r => r.pr_id === p.id && r.is_published === true && r.state !== 'pending')
      .map(r => ({ user: clean(r.reviewer_user), state: clean(r.state), revisionId: id(r.revision_id) }));
    const discussions = threads && rows(threads.threads).filter(t => t.pr_id === p.id && t.is_published === true && !t.pending_review_id)
      .map(t => {
        const current = !t.is_outdated && t.current_revision_id === p.revisionId && !!t.current_logical_path;
        const last = rows(t.comments).findLast(c => c.is_published === true && !c.deleted_at);
        return { id: id(t.id), version: t.version == null ? undefined : id(t.version), outdated: t.is_outdated, resolved: t.is_resolved, current,
          lastId: last?.id == null ? undefined : id(last.id), lastVersion: last?.version == null ? undefined : id(last.version),
          anchor: { revisionId: id(t.anchor_revision_id), path: clean(t.anchor_logical_path), side: clean(t.anchor_side), line: id(t.anchor_start_line) },
          side: clean(current ? t.current_side : t.anchor_side),
          at: clean(current ? t.current_logical_path : t.anchor_logical_path),
          line: current ? id(t.current_start_line) : id(t.anchor_start_line), last: clean(last?.body_markdown, 500) };
      });
    return { ...p, warnings, checks, blockers, jobs, decisions, discussions,
      mergeable: warnings.length ? undefined : merge?.mergeable, approvals: merge?.valid_approvers?.length ?? (merge ? 0 : undefined),
      unresolved: merge?.unresolved_thread_count, outdatedUnresolved: merge?.outdated_unresolved_count,
      required: merge?.required_min_approvals, vetoes: merge?.active_vetoes?.map(v => clean(v.reviewer_user)) };
  }
}
