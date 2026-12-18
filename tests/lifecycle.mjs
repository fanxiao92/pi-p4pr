// node tests/lifecycle.mjs <Pi CLI .js> <unpacked package directory>
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

assert.equal(process.argv.length, 4, 'Pass the Pi CLI and an unpacked package directory');
const cli = resolve(process.argv[2]), source = resolve(process.argv[3]);
const meta = JSON.parse(await readFile(join(source,'package.json'),'utf8'));
assert.equal(meta.name, 'pi-p4pr');
const paths = await readdir(source, { recursive: true, withFileTypes: true });
for (const p of paths) {
  assert.ok(!p.isSymbolicLink());
  if (!p.isFile()) continue;
  const path = join(p.parentPath,p.name).slice(source.length + 1).replaceAll('\\','/');
  assert.match(path, /^(?:src\/[\w-]+\.js|skills\/p4pr\/SKILL\.md|README\.md|package\.json)$/);
}
const dir = await mkdtemp(join(tmpdir(),'pi-p4pr-lifecycle-'));
const agent = join(dir, 'agent');
const env = { HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, PI_CODING_AGENT_DIR: agent,
  PI_P4PR_STATE_DIR: dir, PI_P4PR_SESSION_FILES: '', PI_P4PR_DISABLE_P4: '1', PI_OFFLINE: '1', npm_config_offline: 'true' };
for (const key of ['PATH','SystemRoot','ComSpec','PATHEXT','TEMP','TMP','LANG']) if (process.env[key]) env[key] = process.env[key];
function run(...args) {
  return execFileSync(process.execPath, [cli, '--agent-dir',agent,...args], { cwd: dir, env, encoding: 'utf8', timeout: 25000, windowsHide: true });
}
async function resources(present) {
  const child = spawn(process.execPath,[cli,'--agent-dir',agent,'--mode','rpc','--offline','--no-session','--no-mcp','--no-approve'],
    { cwd: dir, env, windowsHide: true, timeout: 20000, stdio: ['pipe','pipe','ignore'] });
  const closed = once(child,'close');
  const lines = createInterface({ input: child.stdout });
  try {
    child.stdin.write(JSON.stringify({ type: 'get_commands' }) + '\n');
    for await (const line of lines) {
      if (!line.startsWith('{')) continue;
      const r = JSON.parse(line);
      if (r.command !== 'get_commands') continue;
      assert.equal(r.success,true);
      const found = r.data.commands.filter(c => ['p4pr','skill:p4pr'].includes(c.name)).map(c => `${c.source}:${c.name}`).sort();
      assert.deepEqual(found,present ? ['extension:p4pr','skill:skill:p4pr'] : []);
      return;
    }
    assert.fail('No Pi command inventory');
  } finally { lines.close(); child.stdin.end(); await closed; }
}
try {
  const { Journal } = await import(pathToFileURL(join(source,'src/journal.js')));
  const client = { origin: 'https://example.invalid', user: 'fixture' };
  const journal = new Journal(client, env);
  journal.transact('cleanup:1:2',{ format: 1 }, s => { s.attempt = 'do-not-replay'; });
  const id = journal.prepare({ prId: 85, streamId: 8, revisionId: 850, rev: 3, manifest: 'a'.repeat(64), threadId: 36,
    action: 'reply', bodyHash: 'digest', lastId: 10, priorHash: 'before', fingerprint: 'event' });
  journal.claim(id);
  const installed = () => run('list').replaceAll('\\','/').toLowerCase().includes(source.replaceAll('\\','/').toLowerCase());
  assert.ok(!installed());
  run('install',source); assert.ok(installed()); await resources(true);
  // Simulate the v1 discussion table before loading the current build. Only touches the disposable database.
  const old = new DatabaseSync(join(dir,'operations.sqlite'));
  old.exec('DROP INDEX active_target; DROP INDEX consumed_intent; ALTER TABLE operations RENAME TO discussion; PRAGMA user_version=1');
  old.close();
  run('update',source); assert.ok(installed()); await resources(true);
  const migrated = new Journal(client,env);
  assert.equal(migrated.list()[0].id,id);
  assert.throws(() => migrated.claim(id), /未核实/);
  run('remove',source); assert.ok(!installed()); await resources(false);
  const next = new Journal(client,env);
  assert.equal(next.list()[0].state,'unknown');
  assert.equal(next.transact('cleanup:1:2',{ format: 1 },s => s.attempt),'do-not-replay');
  const db = new DatabaseSync(join(dir,'operations.sqlite')); db.exec('PRAGMA user_version = 99'); db.close();
  assert.throws(() => next.list(), /不兼容/);
  console.log('PASS isolated Pi install → list → update local source → remove. RPC inventory verified. Schema 1 → 2 retained progress, incompatible database rejected.');
} finally { await rm(dir, { recursive: true, force: true }); }
