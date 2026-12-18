import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { p4Fixture } from './p4-fixture.mjs';

export async function authorHost(entry, register) {
  let cleanup;
  const f = await p4Fixture({ after(fn) { cleanup = fn; } });
  try {
    const { workspace } = await import(new URL('./p4.js', entry));
    const events = new Map();
    let tool, command;
    register({ on: (k, fn) => events.set(k, fn), registerCommand: (_, def) => { command = def; },
      registerTool(def) { if (def.name === 'p4pr_cl') tool = def; } }, (cwd, options) => {
      assert.equal(cwd, f.dir);
      return workspace(cwd, { ...options, run: f.run });
    });
    const prompts = [], messages = [], screens = [], edits = [];
    const ctx = { mode: 'tui', hasUI: true, cwd: f.dir, ui: {
      notify(text) { messages.push(text); }, setStatus() {},
      select(title, names) {
        const pick = prompts.shift();
        if (!pick) return;
        const option = names.find(x => x.startsWith(pick));
        assert.ok(option, `${title}: ${pick}`);
        return option;
      },
      async editor(title, value) { return edits.shift()(title, value); },
      custom(factory) {
        let result;
        const terminal = { rows: 21 };
        const panel = factory({ terminal, requestRender() {} }, { fg: (_, s) => s }, {}, v => { result = v; });
        const narrow = panel.render(38).join('\n');
        assert.match(narrow, /只读预览/);
        assert.doesNotMatch(narrow, /打开确认框/);
        if (narrow.includes('编辑或查关联')) {
          panel.handleInput(' ');
          assert.notEqual(panel.render(38).join('\n'), narrow);
        }
        terminal.rows = 110;
        screens.push(panel.render(120).join('\n'));
        panel.handleInput('\r');
        assert.equal(result, undefined);
        panel.handleInput('\x1b');
        assert.equal(result, false);
        return result;
      },
    } };
    const call = async params => {
      const r = await tool.execute('cl', params, new AbortController().signal, undefined, ctx);
      assert.ok(!r.isError, r.content[0].text);
      return JSON.parse(r.content[0].text);
    };
    const initial = { view: 'preview', cl: 123, source: 'shelf' };
    const p = await call(initial);
    assert.deepEqual(p.files[0].lines, ['-1 Grant();', '+1 GrantOnce();']);
    const suggestion = { ...initial, view: 'propose', snapshotId: p.snapshotId, title: '奖励仅发一次', body: '未运行测试。' };
    await call(suggestion);
    prompts.push('CL 123', '查看两份', '原搁置', '编辑', '返回');
    edits.push((_, value) => { assert.equal(value, suggestion.title); return '限制重复领取'; },
      (_, value) => { assert.equal(value, suggestion.body); return value; });
    await command.handler('cl', ctx);
    assert.deepEqual(prompts, []);
    assert.deepEqual(edits, []);
    assert.match(screens[0], /内容变化/);
    assert.match(screens[1], /奖励仅发一次/);
    assert.match(screens[2], /限制重复领取/);
    assert.doesNotMatch(screens.join(''), /GrantLater/);
    assert.deepEqual(messages, ['已保存到当前会话，未搁置或提审。']);
    prompts.push('原搁置', '编辑', '返回');
    edits.push(() => '放弃编辑', () => undefined);
    await command.handler('CL 123', ctx);
    assert.match(screens.at(-1), /限制重复领取/);
    assert.doesNotMatch(screens.at(-1), /放弃编辑/);
    events.get('session_shutdown')();
    events.get('session_start')({}, { ...ctx, hasUI: false, mode: 'print' });
    prompts.push('原搁置', '编辑');
    edits.push(() => '不能保存旧稿', async () => { await writeFile(f.file, 'Late();\n'); return '未验证。'; });
    await command.handler('cl 123', ctx);
    assert.doesNotMatch(screens.at(-1), /限制重复领取/);
    assert.match(messages.at(-1), /已变化/);
    const before = f.calls.length;
    await command.handler('cl default', ctx);
    assert.match(messages.at(-1), /Default/);
    assert.equal(f.calls.length, before);
    events.get('session_shutdown')();
  } finally { await cleanup(); }
}
