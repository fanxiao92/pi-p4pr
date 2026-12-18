import { pendingPreview } from './pending.js';
import { authorize, cancelled, ensure, fingerprint, interactive, Ledger } from './operations.js';

const partial = '暂存或发布未完全核实，停止后续操作，不重发。';
const positive = n => Number.isSafeInteger(n) && n > 0;
const itemHash = x => fingerprint([x.path, x.side, x.line, x.end ?? x.line, x.thread, x.body]);

// A backend must attest to an unfiltered set and bind each mutation to exactly that version.
// The current REST Client deliberately supplies no such capability.
export async function publishBatch(ctx, client, ref, book, { signal, show, env }) {
  const adapter = client.reviewBatch;
  if (!adapter?.conditional) {
    await show(await pendingPreview(client, ref, book), true);
    return { state: 'preview', message: '服务端没有完整范围和条件提交保证，未暂存或发布。' };
  }
  const key = client.sessionKey, ledger = new Ledger(client, env);
  const inspect = async () => {
    await adapter.verify(key, ref);
    let set;
    const lines = await pendingPreview(client, ref, book, data => { set = data; });
    const { p, selected, remote } = set;
    const stamp = await adapter.attest(p, remote);
    ensure(stamp && stamp.complete === true && stamp.version && stamp.count === (remote?.comments.length || 0)
      && key && client.sessionKey === key && p.state === 'open' && p.author !== client.user, '无法证明草稿完整性，未发送。');
    const original = (remote?.comments || []).map(c => {
      const t = remote.threads.find(t => t.id === c.thread_id);
      const note = t ? { path: t.anchor_logical_path, side: t.anchor_side, line: t.anchor_start_line, end: t.anchor_end_line }
        : { thread: c.thread_id };
      return [c.id, itemHash({ ...note, body: c.body_markdown })];
    });
    const hashes = selected.map(itemHash);
    ensure(hashes.length + original.length > 0 && new Set([...hashes, ...original.map(x => x[1])]).size === hashes.length + original.length,
      '没有待发布内容或存在重复意见，请人工核对。');
    const op = { action: 'batch', streamId: p.streamId, prId: p.id, revisionId: p.revisionId, rev: p.rev, manifest: p.digest,
      reviewId: remote?.review.id, bodyHash: fingerprint(remote?.review.body_markdown || ''), original, hashes, added: [], stage: 'prepare' };
    lines.splice(2,1,'仅发布评论，不表态、不解决讨论。');
    lines.splice(-2,2,`先逐条暂存 ${hashes.length} 条，再整份发布 ${hashes.length + original.length} 条。暂存可能部分完成。`);
    return { op: { ...op, fingerprint: fingerprint([op, stamp.version]) }, lines, stamp, selected: structuredClone(selected), originals: selected };
  };
  const approval = await authorize(ctx, signal, show, inspect);
  if (!approval) return cancelled;
  const { op, selected, until } = approval;
  let version = approval.stamp.version;
  const record = ledger.begin(op);
  const before = async stage => {
    await adapter.verify(key, ref);
    interactive(ctx, signal);
    ensure(client.sessionKey === key && Date.now() < until, partial);
    ledger.patch(record.id, { stage });
  };
  try {
    for (const [i, note] of selected.entries()) {
      await before(`append:${i}`);
      let lost = false;
      try { await adapter.append(ref, version, note); } catch { lost = true; }
      const state = await adapter.read(ref, record.reviewId);
      const items = state?.items || [];
      const expected = [...op.original, ...record.added];
      const last = items.at(-1);
      ensure(state?.complete && state.version && state.version !== version && state.state === 'pending' && state.revisionId === op.revisionId
        && positive(state.reviewId) && (!record.reviewId || state.reviewId === record.reviewId) && state.bodyHash === op.bodyHash
        && items.length === expected.length + 1 && expected.every(([id,h],j) => id === items[j].id && h === itemHash(items[j]))
        && positive(last.id) && !expected.some(([id]) => id === last.id) && op.hashes[i] === itemHash(last), partial);
      record.reviewId = state.reviewId;
      record.added.push([last.id, itemHash(last)]);
      ledger.patch(record.id, { reviewId: record.reviewId, added: record.added, stage: 'staged' });
      version = state.version;
      if (lost) return { state: 'partial', message: `已核实暂存 ${record.added.length} 条，响应中断，未发布。` };
    }
    await before('submit');
    try { await adapter.submit(ref, record.reviewId, version, 'commented'); } catch { /* read back only */ }
    const proof = await batchEvidence(client, { ...record, stage: 'submit' });
    ensure(proof, partial);
    ledger.patch(record.id, proof);
    for (const [i, note] of approval.originals.entries()) if (itemHash(note) === op.hashes[i]) note.selected = false;
    return { state: 'done', message: proof.evidence };
  } catch { return { state: 'unknown', message: `${partial} 已核实新增 ${record.added.length} 条。` }; }
}

export async function batchEvidence(client, op) {
  if (!client.reviewBatch?.conditional || op.stage === 'prepare') return;
  const s = await client.reviewBatch.read({ id: op.prId, revisionId: op.revisionId }, op.reviewId);
  const expected = [...op.original,...op.added];
  if (!s?.complete || !positive(s.reviewId) || (op.reviewId && s.reviewId !== op.reviewId) || s.revisionId !== op.revisionId
      || s.bodyHash !== op.bodyHash || !Array.isArray(s.items) || s.items.length < expected.length
      || !expected.every(([id,h],i) => id === s.items[i].id && h === itemHash(s.items[i]))) return;
  if (op.stage === `append:${op.added.length}` && s.state === 'pending' && s.items.length === expected.length + 1) {
    const last = s.items.at(-1);
    if (!positive(last.id) || expected.some(([id]) => id === last.id) || itemHash(last) !== op.hashes[op.added.length]) return;
    return { state: 'unknown', stage: 'staged', reviewId: s.reviewId, added: [...op.added,[last.id,itemHash(last)]] };
  }
  if (op.stage === 'submit' && s.state === 'commented' && op.reviewId && op.hashes.length === op.added.length && s.items.length === expected.length) {
    return { state: 'done', receipt: s.reviewId, evidence: `已核实整份纯评论评审 ${s.reviewId}，共 ${expected.length} 条。` };
  }
}
