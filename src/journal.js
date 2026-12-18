import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Problem } from './api.js';

export const hash = text => createHash('sha256').update(text).digest('hex');
const account = client => hash(JSON.stringify([client.origin, client.user]));
const retention = 30 * 24 * 3600 * 1000;

function location(env) {
  const base = env.PI_P4PR_STATE_DIR ?? join(env.LOCALAPPDATA || join(homedir(), '.local', 'state'), 'pi-p4pr');
  if (!isAbsolute(base)) throw new Problem('操作记录目录必须是本机绝对路径。');
  return join(base, 'operations.sqlite');
}

// Open briefly for each synchronous transition. Never hold a transaction over HTTP or an editor dialog.
export class Journal {
  #file;
  #account;
  constructor(client, env = process.env) {
    this.#file = location(env);
    this.#account = account(client);
  }
  static exists(env = process.env) { return existsSync(location(env)); }

  #access(fn, create = false) {
    if (!create && !existsSync(this.#file)) return [];
    let db;
    try {
      mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
      db = new DatabaseSync(this.#file);
      db.exec('PRAGMA busy_timeout = 1500; PRAGMA synchronous = FULL; PRAGMA trusted_schema = OFF;');
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if ((version === 0 && create) || version === 1) {
        db.exec(`BEGIN IMMEDIATE;
          CREATE TABLE IF NOT EXISTS operations (
            id TEXT PRIMARY KEY, account TEXT NOT NULL, prId INTEGER NOT NULL, streamId INTEGER NOT NULL,
            revisionId INTEGER NOT NULL, rev INTEGER NOT NULL, manifest TEXT NOT NULL, threadId INTEGER,
            version INTEGER, action TEXT NOT NULL CHECK(action IN ('reply','resolve','unresolve','approved','changes_requested')),
            bodyHash TEXT NOT NULL, lastId INTEGER NOT NULL, priorHash TEXT NOT NULL, fingerprint TEXT NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('not_sent','unknown','done')), started INTEGER NOT NULL,
            updated INTEGER NOT NULL, receipt INTEGER, acknowledged INTEGER NOT NULL DEFAULT 0, evidence TEXT
          ) STRICT;
          CREATE UNIQUE INDEX IF NOT EXISTS active_target ON operations(account,prId,coalesce(threadId,0)) WHERE state='unknown';
          CREATE UNIQUE INDEX IF NOT EXISTS consumed_intent ON operations(account,fingerprint) WHERE state!='not_sent';
          ${version === 1 ? 'INSERT INTO operations SELECT * FROM discussion WHERE true ON CONFLICT(id) DO NOTHING;' : ''}
          PRAGMA user_version = 2; COMMIT;`);
      } else if (version !== 2) throw new Problem('操作记录格式不兼容，已保留原数据并暂停写入。');
      return fn(db);
    } catch (error) {
      if (error instanceof Problem) throw error;
      throw new Problem('无法安全读写操作记录。请检查本机目录、空间或其他实例，勿重发。');
    } finally { db?.close(); }
  }

  // Short, synchronous read-modify-write. A second host must observe the claim before any I/O starts.
  transact(scope, initial, change) {
    return this.#access(db => {
      db.exec(`BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS shared_state (
        account TEXT NOT NULL, scope TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(account,scope)) STRICT;`);
      const row = db.prepare('SELECT value FROM shared_state WHERE account=? AND scope=?').get(this.#account, scope);
      const state = row ? JSON.parse(row.value) : initial;
      if (state.format !== initial.format) throw new Problem('本地记录版本不兼容，请保留原数据。');
      const result = change(state);
      if (result?.then) throw new Problem('不能在本地事务中等待网络。');
      const value = JSON.stringify(state);
      if (value !== row?.value) db.prepare('INSERT OR REPLACE INTO shared_state VALUES(?,?,?)').run(this.#account, scope, value);
      db.exec('COMMIT');
      return result;
    }, true);
  }

  list(includeDone = false) {
    return this.#access(db => db.prepare(`SELECT * FROM operations WHERE account=? AND (state!='done' OR ?=1)
      ORDER BY started DESC`).all(this.#account, Number(includeDone)));
  }

  prepare(op) {
    const id = randomUUID(), now = Date.now();
    this.#access(db => {
      db.prepare("DELETE FROM operations WHERE account=? AND state='done' AND updated<?").run(this.#account, now - retention);
      db.prepare(`INSERT INTO operations(id,account,prId,streamId,revisionId,rev,manifest,threadId,version,action,
        bodyHash,lastId,priorHash,fingerprint,state,started,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'not_sent',?,?)`)
        .run(id, this.#account, op.prId, op.streamId, op.revisionId, op.rev, op.manifest, op.threadId ?? null, op.version ?? null,
          op.action, op.bodyHash, op.lastId, op.priorHash, op.fingerprint, now, now);
    }, true);
    return id;
  }

  // The unique indexes arbitrate across processes. A crash after this commit must never permit another POST.
  claim(id) {
    const count = this.#access(db => db.prepare(`UPDATE OR IGNORE operations SET state='unknown',updated=?
      WHERE account=? AND id=? AND state='not_sent'`).run(Date.now(), this.#account, id).changes);
    if (count !== 1) throw new Problem('该目标已有未核实操作或相同预览已执行。本次未发送，请打开「未完成操作」。');
  }

  receipt(id, objectId) {
    const count = this.#access(db => db.prepare(`UPDATE operations SET receipt=?,updated=? WHERE account=? AND id=?
      AND state IN ('unknown','done') AND (receipt IS NULL OR receipt=?)`).run(objectId, Date.now(), this.#account, id, objectId).changes);
    if (count !== 1) throw new Problem('未能记录服务端回执，请先核对结果，勿重发。');
  }

  complete(id, objectId, evidence) {
    const count = this.#access(db => db.prepare(`UPDATE operations SET state='done',receipt=?,evidence=?,updated=?
      WHERE account=? AND id=? AND state IN ('unknown','done') AND (receipt IS NULL OR receipt=?)`)
      .run(objectId, evidence, Date.now(), this.#account, id, objectId).changes);
    if (count !== 1) throw new Problem('记录冲突，请人工核实结果，勿重发。');
  }

  acknowledge(id) {
    this.#access(db => db.prepare("UPDATE operations SET acknowledged=1 WHERE account=? AND id=? AND state!='done'")
      .run(this.#account, id));
  }
}
