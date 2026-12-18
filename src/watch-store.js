import { randomUUID } from 'node:crypto';
import { Journal, hash } from './journal.js';
import { Problem } from './api.js';

// One reservation for foreground and background inbox reads, including the time before the response arrives.
export function sharedInbox(client, env, now = Date.now) {
  const db = new Journal(client, env);
  const run = fn => db.transact('inbox', { format: 1, next: 0 }, fn);
  const scope = hash(client.sessionKey);
  return {
    start(entry) {
      return run(s => {
        if (s.scope !== scope) {
          delete s.result; delete s.etag; delete s.error; delete s.request;
          s.scope = scope;
        }
        if (s.result && (!entry.result || s.result.checkedAt > entry.result.checkedAt)) {
          Object.assign(entry, { result: s.result, etag: s.etag, interval: s.interval });
        }
        if (now() < s.next) {
          entry.next = s.next;
          if (s.error) throw new Problem('收件箱读取失败，正在退避。', s.error, Math.ceil((s.next - now()) / 1000));
          if (!entry.result) throw new Problem('收件箱冷却中，暂无可用快照。', 429, Math.ceil((s.next - now()) / 1000));
          return;
        }
        s.next = now() + 120000;
        return s.request = randomUUID();
      });
    },
    finish(request, entry) {
      run(s => {
        if (s.request !== request || s.scope !== scope) return;
        delete s.request;
        s.next = Math.max(s.next, entry.next);
        s.error = entry.error ? entry.error.status || 503 : undefined;
        s.interval = entry.interval;
        // No comments, code, credentials or remote titles in durable watch state.
        s.result = entry.result && { ...entry.result, items: entry.result.items.map(p => ({ ...p, title: `PR #${p.number}` })) };
        s.etag = entry.etag && /^(?:W\/)?"[\w.:/-]{1,180}"$/.test(entry.etag) ? entry.etag : undefined;
      });
    },
  };
}

export const periods = { queue: 30, checks: 60, inbox: 180, waiting: 300, draft: 600 };
export class WatchStore {
  constructor(client, env) { this.db = new Journal(client, env); }
  run(fn) {
    return this.db.transact('watch', { format: 1, enabled: true, mine: true, inbox: true, mute: false, merged: true,
      intervals: { ...periods }, items: {}, due: {}, failures: {}, until: 0, generation: 0 }, fn);
  }
  read() { return this.run(s => s); }
  set(action, id, value) {
    return this.run(s => {
      const item = id && (s.items[id] ??= { id, mode: 'on' });
      if (action === 'intervals') {
        for (const [k, seconds] of Object.entries(value)) {
          if (!Object.hasOwn(periods, k) || !Number.isSafeInteger(seconds) || seconds < (k === 'inbox' ? 120 : 15) || seconds > 86400) throw new Problem('轮询周期无效。');
          s.intervals[k] = seconds;
        }
      } else if (action === 'smart' && item) {
        item.smart = value; delete item.analysis;
        if (value) item.smartFrom = Object.values(item.pending || {});
      } else if (action === 'mute') (item || s).mute = !!value;
      else if (action === 'refresh') {
        if (item) s.due[id] = 0; else s.due = {};
      } else if (['mine','inbox','merged'].includes(action)) s[action] = !!value;
      else if (['on','pause','stop'].includes(action)) {
        if (item) {
          item.mode = action; item.manual = true;
          if (action !== 'on') { delete item.pending; delete item.analysis; }
          if (action === 'stop') { item.smart = false; delete item.last; }
          s.due[id] = 0;
        } else {
          s.enabled = action === 'on';
          if (s.enabled) { delete s.unauthorized; s.due = {}; }
          if (action === 'stop') {
            s.items = {}; delete s.inboxSeen; s.mine = s.inbox = false;
          }
        }
      } else throw new Problem('未知跟进设置。');
      s.generation++;
    });
  }
}
