import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';

const down = '\x1b[B', up = '\x1b[A';
const theme = { fg: (_, text) => text };

export async function panelHost(entry, env) {
  const { panel } = await import(new URL('./panel.js', entry));
  const { connect } = await import(new URL('./queries.js', entry));
  const { client } = await connect('', { env });
  await reviewSelection(entry, client);
  const terminal = { rows: 40, columns: 115 };
  const events = new EventEmitter();
  const tui = { terminal, requestRender() { events.emit('render'); } };
  const view = panel({ client, position: {}, status() {} }, tui, theme, () => assert.fail('selection closed panel'));
  const render = () => view.render(terminal.columns);
  async function loaded(id) {
    const signal = AbortSignal.timeout(5000);
    while (!render().join('\n').includes(`id:${id} ·`)) await once(events, 'render', { signal });
    return render();
  }
  try {
    const initial = await loaded(81);
    view.handleInput(down);
    const pending = render(); // Before the debounce fires; a settled-only check misses this frame.
    assert.match(pending.join('\n'), /› #6/);
    assert.doesNotMatch(pending.join('\n'), /id:81 ·|Reward.cs:42/);
    assert.match(pending.join('\n'), /正在核对/);
    const next = await loaded(72);
    assert.deepEqual([initial.length, pending.length, next.length], Array(3).fill(initial.length), 'PR panel rows: before, loading, ready');
    assert.equal(pending.at(-1), initial.at(-1));
    const divider = rows => rows.map(row => row.includes(' │ '));
    assert.deepEqual(divider(pending), divider(initial));
    assert.deepEqual(divider(next), divider(initial));
    view.handleInput(down);
    assert.deepEqual(render(), next, 'Down at the last item must not clear or reload it');
    view.handleInput(up);
    assert.equal(render().length, initial.length);
    assert.equal((await loaded(81)).length, initial.length);
    const first = render();
    view.handleInput(up);
    assert.deepEqual(render(), first, 'Up at the first item must not clear or reload it');
    Object.assign(terminal, { rows: 22, columns: 51 });
    const narrow = render();
    assert.ok(narrow.length < initial.length);
    view.handleInput(down);
    assert.equal(render().length, narrow.length);
    assert.match(render().join('\n'), /› #6/);
  } finally { view.dispose(); }
}

async function reviewSelection(entry, client) {
  const { openReview } = await import(new URL('./review-panel.js', entry));
  const { Notebook, review } = await import(new URL('./review.js', entry));
  const ref = await client.detail({ id: 85 });
  const book = new Notebook();
  const diff = await review(client, ref, { fileId: 8500, revisionId: ref.revisionId });
  book.save(client, diff, 'RIGHT', 21, '检查重复领取。'.repeat(12));
  let step = 0;
  const ui = { custom(factory) {
    let action;
    const view = factory({ terminal: { rows: 24 }, requestRender() {} }, theme, {}, value => { action = value; });
    if (step++ === 0) view.handleInput('\r');
    else {
      const before = view.render(51);
      view.handleInput(down);
      const focused = view.render(51);
      assert.match(focused.join('\n'), /拟稿：检查重复领取/);
      assert.equal(focused.length, before.length, 'wrapped note must stay inside the review panel');
      view.handleInput(up);
      assert.deepEqual(view.render(51), before);
      view.handleInput('q');
    }
    return action;
  } };
  await openReview({ ui }, client, ref, book);
  assert.equal(step, 2);
}
