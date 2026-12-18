import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { workspace } from '../src/p4.js';

export async function p4Fixture(t) {
  const temp = await mkdtemp(join(tmpdir(), 'pi-p4pr-cl-'));
  const root = await realpath(temp), dir = join(root, 'Game');
  await mkdir(dir);
  const stream = '//demo/main', path = `${stream}/Game/领奖 & retry.cs`;
  const file = join(dir, '领奖 & retry.cs');
  const user = 'lin', client = 'lin-PC';
  const state = { user, client, stream, path, file, dir, root, calls: [],
    opened: [{ path, action: 'edit', type: 'text', rev: '5' }],
    stored: [{ path, action: 'edit', type: 'text', rev: '5', body: 'GrantOnce();\n' }],
    base: new Map([[`${path}#5`, 'Grant();\n']]),
    description: '处理重连奖励', clients: [{ client, Owner: user, Root: root, Host: 'pc' }] };
  await writeFile(file, 'GrantLater();\r\n');
  const server = { userName: user, clientName: client, ServerID: 'dev', serverAddress: 'test.invalid:1666', clientHost: 'pc' };
  const metadata = { change: '123', status: 'pending', user, client };
  const bytes = value => Buffer.from(value);
  function describe(shelf) {
    const desc = { ...metadata, desc: state.description };
    if (state.stored.length) desc.shelved = '';
    for (const [i, f] of (shelf ? state.stored : state.opened).entries()) {
      desc[`depotFile${i}`] = f.path;
      for (const field of ['action', 'type', 'rev']) desc[field + i] = f[field];
      if (shelf && f.body !== undefined) desc[`digest${i}`] = createHash('md5').update(f.body).digest('hex');
    }
    return [desc];
  }
  function answer(cmd, args, name) {
    const target = args.at(-1);
    switch (cmd) {
      case 'info': return [{ ...server, clientName: name || client }];
      case 'clients': return state.clients;
      case 'client':
        assert.deepEqual(args, ['-o', name]);
        return [{ Client: name, Owner: user, Stream: stream, Root: root, Host: 'PC', LineEnd: 'win' }];
      case 'where': return target === join(dir, '...')
        ? [{ depotFile: `${stream}/Game/...`, path: target, clientFile: `//${name}/Game/...` }]
        : [{ depotFile: target, path: join(root, target.slice(stream.length + 1)), clientFile: target.replace(stream, `//${name}`) }];
      case 'changes': {
        const status = args[args.indexOf('-s') + 1];
        assert.deepEqual(args, ['-l', '-s', status, '-u', user, '-c', name]);
        return status === 'shelved' && !state.stored.length ? [] : [
          { ...metadata, desc: state.description }, { ...metadata, change: '999', user: 'other' },
          { ...metadata, change: 'default' }, { ...metadata, change: '128', client: 'elsewhere' }];
      }
      case 'describe':
        if (target === '920') return [];
        assert.equal(target, '123'); return describe(args.includes('-S'));
      case 'fstat': {
        const f = (args.includes('-Rs') ? state.stored : state.opened).find(f => f.path === target);
        return [{ depotFile: target, change: '123', actionOwner: user, action: f.action, type: f.type, workRev: f.rev, isMapped: '' }];
      }
      case 'print': {
        assert.deepEqual(args.slice(0, -1), ['-q', '-L', 'unix']);
        if (target.endsWith('@=123')) return bytes(state.stored.find(f => f.path === target.slice(0, -5)).body);
        assert.ok(state.base.has(target), `unexpected base ${target}`);
        return bytes(state.base.get(target));
      }
      default: assert.fail(`Unexpected command: ${cmd}`);
    }
  }
  const run = async (argv, raw) => {
    const args = [...argv];
    if (!raw) assert.deepEqual(args.splice(0, 2), ['-ztag', '-Mj']);
    const name = args[0] === '-c' ? args.splice(0, 2)[1] : undefined;
    const cmd = args.shift();
    assert.equal(raw, cmd === 'print');
    state.calls.push({ cmd, args, name });
    const value = answer(cmd, args, name);
    const result = await state.mutate?.(cmd, value, args, name) ?? value;
    return Buffer.isBuffer(result) ? result : bytes(result.map(v => JSON.stringify(v)).join('\r\n'));
  };
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    assert.ok(state.calls.every(c => ['info','clients','client','where','changes','describe','fstat','print'].includes(c.cmd)));
  });
  return Object.assign(state, { run, open: options => workspace(dir, { ...options, run }) });
}
