// Optional integration check: node tests/host.mjs <Pi CLI .js> [unpacked package root]. Node >=22.15.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { discussionFixture } from './thread-fixture.mjs';
import { authorHost } from './author-host.mjs';
import { flows } from './flow-host.mjs';
import { panelHost } from './panel-host.mjs';

if (!process.argv[2]) throw new Error('Pass the installed Pi dist/bundle/cli.js path.');
const parentURL = pathToFileURL(resolve(process.argv[2])).href;
const entry = process.argv[3] ? pathToFileURL(resolve(process.argv[3], 'src/index.js')) : new URL('../src/index.js', import.meta.url);
const mock = await discussionFixture();
Object.assign(process.env, mock.env, { PI_P4PR_DISABLE_P4: '1' });
const peers = new Set(['typebox', '@earendil-works/pi-ai', '@earendil-works/pi-tui']);
const hooks = registerHooks({ resolve(name, context, next) {
  return next(name, peers.has(name) ? { ...context, parentURL } : context);
} });
try {
  const { default: extension, registerP4pr } = await import(entry.href);
  const tools = new Map(), events = new Map(), commands = new Map();
  extension({ on: (k, v) => events.set(k, v), registerCommand: (k, v) => commands.set(k, v), registerTool: t => tools.set(t.name, t) });
  assert.ok(commands.has('p4pr'));
  await panelHost(entry, mock.env);
  assert.deepEqual([...tools.keys()].sort(), ['p4pr_cl', 'p4pr_discuss', 'p4pr_draft', 'p4pr_manage', 'p4pr_query', 'p4pr_verdict']);
  const run = (name, params, ctx) => tools.get(name).execute('case', params, new AbortController().signal, undefined, ctx);
  const rpc = { mode: 'rpc', hasUI: true, ui: {} };
  const target = 'id:85';
  const read = async params => {
    const r = await run('p4pr_query', params, rpc);
    assert.ok(!r.isError);
    return JSON.parse(r.content[0].text);
  };
  assert.equal((await read({ view: 'rereview' })).items[0].id, 85);
  const detail = await read({ view: 'detail', target });
  const { revisionId } = detail;
  const files = await read({ view: 'files', target, revisionId });
  const fileId = files.files[0].fileId;
  const diff = await read({ view: 'diff', target, revisionId, fileId });
  assert.equal(diff.diff.lines[1].right, 21);
  const draft = { target, fileId, revisionId, side: 'RIGHT', line: 21, body: 'Only a local suggestion' };
  const input = { target, revisionId, threadId: 36, action: 'reply', body: 'Smoke reply '.repeat(15).trim() };
  for (const mode of ['rpc', 'json', 'print']) {
    const ctx = { ...rpc, mode, hasUI: mode === 'rpc' };
    const before = mock.calls.length;
    for (const [name, args] of [['p4pr_manage', { action: 'enqueue', target, revisionId }], ['p4pr_cl', { view: 'list' }], ['p4pr_draft', draft], ['p4pr_discuss', input], ['p4pr_verdict', { target, revisionId, action: 'approved', body: '' }]]) {
      assert.equal((await run(name, { ...args, confirmed: true }, ctx)).isError, true);
    }
    assert.equal(mock.calls.length, before);
  }
  let confirmations = 0;
  const ctx = { mode: 'tui', hasUI: true, ui: {
    custom(factory) {
      let choice;
      const component = factory({ terminal: { rows: 14 }, requestRender() {} }, { fg: (_, t) => t }, {}, value => { choice = value; });
      assert.match(component.render(44).join('\n'), /操作预览/);
      component.handleInput('\r');
      assert.equal(choice, undefined, 'Enter must not approve an unread preview');
      for (let j = 0; j < 80 && !component.render(44).join('\n').includes('打开确认框'); j++) component.handleInput('\x1b[B');
      assert.match(component.render(44).join('\n'), /正文结束/);
      component.handleInput('\r');
      return choice;
    },
    confirm() { confirmations++; return false; },
  } };
  assert.ok(!(await run('p4pr_draft', draft, ctx)).isError);
  assert.equal((await run('p4pr_draft', draft, ctx)).isError, true);
  const cancelled = await run('p4pr_discuss', input, ctx);
  assert.equal(cancelled.details.state, 'cancelled');
  assert.equal(confirmations, 1);
  assert.equal(mock.state.writes, 0);
  events.get('session_shutdown')();
  events.get('session_start')({}, ctx);
  assert.ok(!(await run('p4pr_draft', draft, ctx)).isError);
  events.get('session_shutdown')();
  const old = process.env.PI_P4PR_SESSION_FILES;
  process.env.PI_P4PR_SESSION_FILES = '';
  try {
    const before = mock.calls.length;
    const r = await run('p4pr_cl', { view: 'list' }, { ...ctx, cwd: mock.dir });
    assert.match(r.content[0].text, /禁用本机 P4/);
    await authorHost(entry, registerP4pr);
    assert.equal(mock.calls.length, before);
  } finally { process.env.PI_P4PR_SESSION_FILES = old; }
  await flows(entry, registerP4pr);
  console.log('PASS: real Pi peers, command + six tools, RPC restrictions, preview gate, offline CL editing, cancellation and session isolation.');
} finally {
  hooks.deregister();
  await mock.close();
}
