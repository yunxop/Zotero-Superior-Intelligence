const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID, createHash } = require('node:crypto');

const hash = value => createHash('sha256').update(value).digest('hex');
const copy = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const fixtures = [];

async function fixture(existingRoot, existingRecords) {
  const root = existingRoot || await fsp.mkdtemp(path.join(os.tmpdir(), 'si-codex-bridge-test-'));
  let now = Date.now(), timerID = 0, failTaskWrites = false, failPrepare = null;
  let prepareGate = null, submitGate = null, selection = [{ id: 1, libraryID: 1, key: 'PAPER001',
    itemType: 'journalArticle', getField: () => 'A selected paper', isAttachment: () => false }];
  const timers = new Map(), writes = [], records = existingRecords || new Map();
  let prepares = 0, imports = 0, saved = records.size, prepareSignal, submitSignal;
  class Clock extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } }
  const disk = {
    makeDirectory: async directory => fsp.mkdir(directory, { recursive: true }),
    getChildren: async directory => (await fsp.readdir(directory)).map(name => path.join(directory, name)),
    stat: async file => { const stat = await fsp.lstat(file); return { size: stat.size,
      type: stat.isFile() ? 'regular' : stat.isSymbolicLink() ? 'symlink' : 'directory' }; },
    exists: async file => { try { await fsp.access(file); return true; } catch (_) { return false; } },
    readJSON: async file => JSON.parse(await fsp.readFile(file, 'utf8')),
    writeJSON: async (file, value, options) => {
      assert.equal(options.tmpPath, file + '.tmp', 'all bridge writes must be atomic');
      assert.equal(options.flush, true);
      if (failTaskWrites && path.basename(path.dirname(file)) === 'tasks') throw new Error('simulated disk full');
      await fsp.writeFile(options.tmpPath, JSON.stringify(value));
      await fsp.rename(options.tmpPath, file);
      writes.push({ file, value: copy(value) });
    },
    remove: async file => fsp.rm(file, { force: true })
  };
  const packetFor = (itemID, prompt, taskType) => ({ schema: 'si-codex-reading-v2', attachmentID: 2,
    libraryID: 1, attachmentKey: 'PDF00001', text: 'PRIVATE_SOURCE_BODY', pages: [{ page: 2, label: '153' }],
    prompt, title: 'A selected paper', taskType, requestHash: hash(JSON.stringify([itemID, prompt, taskType])),
    sourceURI: 'zotero://open-pdf/library/items/PDF00001', skippedPages: [{ page: 1, label: '152' }],
    extractionWarning: 'PDF 第 1 页无可提取文字，已跳过。', resultFormat: { schema: 'si-codex-reading-v2',
      taskType, libraryID: 1, attachmentKey: 'PDF00001', markdown: 'Write the reading result here' } });
  const app = {
    getSummaryPrompt: type => `Default prompt: ${type}`,
    prepareCodexSource: async (itemID, prompt, taskType, { signal }) => {
      prepares++; prepareSignal = signal;
      if (prepareGate) await prepareGate.promise;
      if (failPrepare) throw new Error(failPrepare);
      if (signal.aborted) throw new Error('preparation aborted');
      return packetFor(itemID, prompt, taskType);
    },
    codexPassages: () => ({ passages: Array.from({ length: 23 }, (_, index) => ({ id: index + 1,
      text: `PRIVATE_PASSAGE_${index + 1}`, section: 'Results', sources: [{ page: index + 2, label: String(index + 153) }] })) }),
    importCodexPacket: async (_packet, result, receipt, { signal }) => {
      imports++; submitSignal = signal;
      if (submitGate) await submitGate.promise;
      if (signal.aborted) throw new Error('submission aborted');
      if (!result.markdown || result.invalid) throw new Error('invalid reading result');
      const resultHash = hash(JSON.stringify(result));
      if (receipt && receipt.resultHash === resultHash && records.has(receipt.itemID)) return { ...receipt, duplicate: true };
      const itemID = ++saved + 100;
      const next = { itemID, kind: 'note', title: 'Saved reading note', resultHash, duplicate: false };
      records.set(itemID, next); return next;
    }
  };
  const ctx = vm.createContext({ console, Date: Clock, AbortController, crypto: { randomUUID },
    setTimeout: (fn, ms) => { const id = ++timerID; timers.set(id, { fn, ms }); return id; },
    clearTimeout: id => timers.delete(id), PathUtils: { join: path.join }, IOUtils: disk,
    Zotero: { DataDirectory: { dir: root } }, ZoteroAdapter: { getSelectedItems: () => selection },
    TaskCheckpointCache: { hashText: hash } });
  vm.runInContext(fs.readFileSync('plugin_src/chrome/content/scripts/codex_bridge.js', 'utf8'), ctx);
  const bridge = ctx.SICodexBridge;
  await bridge.init(app);
  const out = { root, bridge, app, ctx, disk, records, writes, timers,
    setSelection(value) { selection = value; }, setPrepareGate(value) { prepareGate = value; },
    setSubmitGate(value) { submitGate = value; }, setPrepareFailure(value) { failPrepare = value; },
    setWriteFailure(value) { failTaskWrites = value; }, tick(ms) { now += ms; },
    get prepares() { return prepares; }, get imports() { return imports; }, get saved() { return saved; },
    get prepareSignal() { return prepareSignal; }, get submitSignal() { return submitSignal; },
    async timer(ms) {
      const [id, entry] = [...timers].find(([, timer]) => timer.ms === ms) || [];
      assert.ok(entry, `timer ${ms} exists`); timers.delete(id); await entry.fn();
    },
    async request(method, args = {}, changes = {}) {
      const request = { version: 1, id: randomUUID(), method, args, createdAt: now, deadlineAt: now + 60000, ...changes };
      const filename = path.join(bridge.folder, 'inbox', request.id + '.json');
      await fsp.writeFile(filename, JSON.stringify(request)); return { request, filename,
        response: () => disk.readJSON(path.join(bridge.folder, 'outbox', request.id + '.json')) };
    }
  };
  fixtures.push(out); return out;
}

async function ready(f, args = {}) {
  const task = await f.bridge.dispatch('si_prepare_reading', { taskType: 'paper_summary', ...args });
  assert.equal(task.status, 'preparing');
  await f.bridge._preparePromise;
  return f.bridge.dispatch('si_get_task', { taskID: task.taskID });
}

(async () => {
  const f = await fixture(), b = f.bridge;
  assert.equal(b.status().enabled, false);
  await assert.rejects(b.dispatch('si_get_selection'), /停用/);
  await b.start();
  assert.equal(f.timers.size, 2, 'poll and heartbeat have independent timers');
  const heartbeat = await f.disk.readJSON(path.join(b.folder, 'status.json'));
  assert.equal(typeof heartbeat.updatedAt, 'number');
  assert.equal(heartbeat.enabled, true);
  assert.equal(heartbeat.tasks, undefined, 'heartbeat does not expose task content');
  const selection = copy(await b.dispatch('si_get_selection'));
  assert.equal(selection.items[0].itemID, 1);
  assert.equal(JSON.stringify(selection).includes(f.root), false);
  await assert.rejects(b.dispatch('__proto__'), /不支持/);
  await assert.rejects(b.dispatch('si_status', { unwanted: 1 }), /不支持的参数/);
  await assert.rejects(b.dispatch('si_status', []), /JSON 对象/);
  await assert.rejects(b.dispatch('si_prepare_reading', { taskType: 'auto_highlight' }), /任务类型/);
  await assert.rejects(b.dispatch('si_prepare_reading', { taskType: 'paper_summary', itemID: 999 }), /当前/);
  f.setSelection([]);
  await assert.rejects(b.dispatch('si_prepare_reading', { taskType: 'paper_summary' }), /只选中一篇/);
  const item = id => ({ id, libraryID: 1, getField: () => `Paper ${id}` });
  f.setSelection([item(1), item(2)]);
  await assert.rejects(b.dispatch('si_prepare_reading', { taskType: 'paper_summary' }), /只选中一篇/);

  // Preparation returns immediately and does not block metadata requests.
  const gate = deferred(); f.setPrepareGate(gate);
  const preparing = await b.dispatch('si_prepare_reading', { itemID: 2, taskType: 'paper_summary', prompt: 'A focused question' });
  assert.equal(preparing.status, 'preparing');
  assert.equal((await b.dispatch('si_get_selection')).items.length, 2);
  await assert.rejects(b.dispatch('si_prepare_reading', { itemID: 1, taskType: 'paper_summary' }), /已有正文准备/);
  await assert.rejects(b.dispatch('si_read_passages', { taskID: preparing.taskID }), /尚未准备/);
  gate.resolve(); await b._preparePromise; f.setPrepareGate(null); f.setSelection([item(1)]);
  const task = await b.dispatch('si_get_task', { taskID: preparing.taskID });
  assert.equal(task.status, 'ready');
  assert.equal(task.passageCount, 23);
  assert.equal(task.sourceURI, 'zotero://open-pdf/library/items/PDF00001');
  assert.equal(task.resultFormat.taskType, 'paper_summary');
  assert.equal(JSON.stringify(task).includes('PRIVATE_'), false, 'task summaries contain no PDF body');
  assert.equal(JSON.stringify(await b.dispatch('si_status')).includes(f.root), false, 'MCP status omits absolute directory');
  const passages = await b.dispatch('si_read_passages', { taskID: task.taskID });
  assert.equal(passages.passages.length, 8); assert.equal(passages.nextOffset, 8); assert.equal(passages.total, 23);
  assert.equal(passages.sourceURI, task.sourceURI);
  assert.deepEqual(copy(passages.passages[0].sources), [{ page: 2, label: '153' }]);
  const tail = await b.dispatch('si_read_passages', { taskID: task.taskID, offset: 20, limit: 20 });
  assert.equal(tail.passages.length, 3); assert.equal(tail.nextOffset, null);
  assert.equal((await b.dispatch('si_read_passages', { taskID: task.taskID, offset: 500 })).passages.length, 0);
  for (const options of [{ limit: 21 }, { limit: 0 }, { offset: -1 }, { offset: 1.5 }]) {
    await assert.rejects(b.dispatch('si_read_passages', { taskID: task.taskID, ...options }), /offset/);
  }
  await assert.rejects(b.dispatch('si_get_task', { taskID: '../outside' }), /UUID/);
  await assert.rejects(b.dispatch('si_get_task', { taskID: randomUUID() }), /找不到/);
  await assert.rejects(b.dispatch('si_list_tasks', { limit: 41 }), /limit/);
  assert.equal((await b.dispatch('si_list_tasks', { limit: 1 })).tasks.length, 1);

  // Validation failures can be corrected; duplicate and alternate versions retain receipts.
  const result = { markdown: 'A valid first result' };
  await assert.rejects(b.dispatch('si_submit_result', { taskID: task.taskID, result: { invalid: true } }), /invalid/);
  assert.equal((await b.dispatch('si_get_task', { taskID: task.taskID })).status, 'ready');
  let completed = await b.dispatch('si_submit_result', { taskID: task.taskID, result });
  assert.equal(completed.status, 'completed'); assert.equal(completed.result.duplicate, false);
  const firstID = completed.result.itemID;
  completed = await b.dispatch('si_submit_result', { taskID: task.taskID, result });
  assert.equal(completed.result.duplicate, true); assert.equal(f.saved, 1);
  completed = await b.dispatch('si_submit_result', { taskID: task.taskID, result: { markdown: 'A revised result' } });
  assert.equal(completed.versions.length, 2); assert.equal(f.saved, 2);
  completed = await b.dispatch('si_submit_result', { taskID: task.taskID, result });
  assert.equal(completed.result.itemID, firstID, 'current receipt matches the version just submitted');
  assert.equal(f.saved, 2);
  f.records.delete(firstID);
  completed = await b.dispatch('si_submit_result', { taskID: task.taskID, result });
  assert.equal(completed.result.duplicate, false); assert.equal(f.saved, 3, 'missing saved items are rebuilt');
  const beforeDiskFailure = f.saved;
  f.setWriteFailure(true);
  const unsynced = await b.dispatch('si_submit_result', { taskID: task.taskID, result: { markdown: 'Saved during disk failure' } });
  assert.equal(unsynced.status, 'completed'); assert.equal(unsynced.receiptPersistent, false);
  assert.match(unsynced.storageWarning, new RegExp(`itemID=${unsynced.result.itemID}`));
  assert.match(b.lastError, /结果已保存到 Zotero/);
  assert.equal(f.saved, beforeDiskFailure + 1);
  f.setWriteFailure(false);
  const recovered = await b.dispatch('si_submit_result', { taskID: task.taskID, result: { markdown: 'Saved during disk failure' } });
  assert.equal(recovered.result.itemID, unsynced.result.itemID); assert.equal(recovered.result.duplicate, true);
  assert.equal(recovered.receiptPersistent, true); assert.equal(recovered.storageWarning, null);
  assert.equal(f.saved, beforeDiskFailure + 1, 'in-memory receipt protects retry after persistence failure');
  const savedTask = await f.disk.readJSON(path.join(b.folder, 'tasks', task.taskID + '.json'));
  assert.equal(savedTask.receipt.itemID, unsynced.result.itemID);

  // Refuse overflow before committing Zotero writes, including new version receipts.
  const maxBytes = b.maxBytes, importsBefore = f.imports;
  b.maxBytes = Buffer.byteLength(JSON.stringify(b.tasks.get(task.taskID))) + 100;
  await assert.rejects(b.dispatch('si_submit_result', { taskID: task.taskID, result: { markdown: 'would overflow receipt storage' } }), /5 MiB/);
  assert.equal(f.imports, importsBefore); b.maxBytes = maxBytes;
  const occupied = new Set(b._occupiedIDs);
  for (let index = occupied.size; index < 40; index++) b._occupiedIDs.add(randomUUID());
  await assert.rejects(b.dispatch('si_prepare_reading', { taskType: 'paper_summary' }), /40 个/);
  b._occupiedIDs = occupied;

  // Files are real temporary disk files; transport rejects stale, malformed and oversized requests.
  const expired = await f.request('si_get_selection', {}, { deadlineAt: b.startedAt - 1 });
  const old = await f.request('si_get_selection', {}, { createdAt: b.startedAt - 1 });
  const unknown = await f.request('delete_everything');
  const mismatch = await f.request('si_status');
  await fsp.writeFile(mismatch.filename, JSON.stringify({ ...mismatch.request, id: randomUUID() }));
  const malformed = await f.request('si_status'); await fsp.writeFile(malformed.filename, '{not JSON');
  const huge = await f.request('si_status'); await fsp.writeFile(huge.filename, 'x'.repeat(maxBytes + 1));
  const ignored = path.join(b.folder, 'inbox', 'not-a-uuid.json'); await fsp.writeFile(ignored, '{}');
  const valid = await f.request('si_get_selection');
  const polling = b.poll(); assert.equal(b.poll(), polling, 'overlapping polls share one promise'); await polling;
  for (const entry of [expired, old]) assert.match((await entry.response()).error, /过期|启动之前/);
  for (const entry of [unknown, mismatch, malformed, huge]) assert.equal((await entry.response()).ok, false);
  assert.match((await huge.response()).error, /5 MiB/);
  assert.equal((await valid.response()).ok, true); assert.equal(await f.disk.exists(valid.filename), false);
  assert.equal(await f.disk.exists(ignored), true, 'unrecognized paths are untouched');
  const retry = await f.request('si_prepare_reading', { taskType: 'paper_summary' });
  await b.poll(); await b._preparePromise;
  const taskCount = b.tasks.size, prepareCount = f.prepares;
  await fsp.writeFile(retry.filename, JSON.stringify(retry.request)); await b.poll();
  assert.equal(b.tasks.size, taskCount); assert.equal(f.prepares, prepareCount, 'same transport UUID is not executed twice');

  // A slow submit must not freeze the heartbeat; stopping it aborts before a DB write.
  const submitGate = deferred(); f.setSubmitGate(submitGate);
  const slowRequest = await f.request('si_submit_result', { taskID: task.taskID, result: { markdown: 'blocked until stop' } });
  const slowPoll = b.poll();
  for (let index = 0; index < 30 && !f.submitSignal; index++) await new Promise(resolve => setImmediate(resolve));
  // Earlier submissions set submitSignal too, so wait until the new request is in flight.
  for (let index = 0; index < 30 && f.imports === importsBefore; index++) await new Promise(resolve => setImmediate(resolve));
  f.tick(2000); await f.timer(1000);
  assert.ok((await f.disk.readJSON(path.join(b.folder, 'status.json'))).updatedAt > heartbeat.updatedAt);
  const countBeforeStop = f.saved;
  await b.stop(); assert.equal(f.submitSignal.aborted, true); assert.equal(f.timers.size, 0);
  submitGate.resolve(); await slowPoll; f.setSubmitGate(null);
  assert.equal(f.saved, countBeforeStop); assert.equal((await f.disk.readJSON(path.join(b.folder, 'status.json'))).enabled, false);
  await assert.rejects(b.dispatch('si_read_passages', { taskID: task.taskID }), /停用/);

  // Restart uses task receipts and does not resume an interrupted extraction.
  const interruptedID = randomUUID();
  await fsp.writeFile(path.join(b.folder, 'tasks', interruptedID + '.json'), JSON.stringify({ version: 1,
    id: interruptedID, itemID: 1, taskType: 'paper_summary', status: 'preparing', title: 'Interrupted',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), versions: [] }));
  const corruptID = randomUUID(), corruptPath = path.join(b.folder, 'tasks', corruptID + '.json');
  await fsp.writeFile(corruptPath, '{invalid');
  const restarted = await fixture(f.root, f.records); await restarted.bridge.start();
  assert.equal(restarted.bridge.tasks.get(interruptedID).status, 'failed');
  assert.match(restarted.bridge.tasks.get(interruptedID).error, /关闭/);
  assert.equal(await fsp.readFile(corruptPath, 'utf8'), '{invalid');
  assert.ok(restarted.bridge._occupiedIDs.has(corruptID), 'unreadable task records still count toward capacity');
  const restartResult = await restarted.bridge.dispatch('si_submit_result', { taskID: task.taskID, result: { markdown: 'Saved during disk failure' } });
  assert.equal(restartResult.result.duplicate, true, 'persisted receipt survives restart');
  await restarted.bridge.stop();

  // Disable cancels a pending extraction and late completions cannot revive it.
  const g = await fixture(); await g.bridge.start();
  const preparationGate = deferred(); g.setPrepareGate(preparationGate);
  const pending = await g.bridge.dispatch('si_prepare_reading', { taskType: 'table_summary' });
  await g.bridge.stop(); assert.equal(g.prepareSignal.aborted, true);
  preparationGate.resolve(); await g.bridge._preparePromise;
  assert.equal(g.bridge.tasks.get(pending.taskID).status, 'failed');
  const pendingFile = await g.disk.readJSON(path.join(g.bridge.folder, 'tasks', pending.taskID + '.json'));
  assert.equal(pendingFile.status, 'failed'); assert.equal(pendingFile.packet, undefined);
  g.setPrepareGate(null); await g.bridge.start(); g.setPrepareFailure('no local OCR text');
  const failed = await ready(g); assert.equal(failed.status, 'failed'); assert.match(failed.error, /OCR/);
  g.setPrepareFailure(null);
  const usable = await ready(g, { taskType: 'paper_annotation' }); assert.equal(usable.status, 'ready');

  const large = await fixture();
  await large.bridge.start();
  const originalPrepare = large.app.prepareCodexSource;
  const paragraphs = Array.from({ length: 1000 }, (_, i) => ({
    id: i + 1, text: 'word '.repeat(370), section: 'Results', sources: [{ page: i + 1 }]
  }));
  large.app.prepareCodexSource = async (...args) => ({
    ...await originalPrepare(...args), text: paragraphs.map(p => p.text).join('\n'), passages: paragraphs
  });
  large.app.codexPassages = () => { throw Error('annotation export already has passages'); };
  const longTask = await ready(large, { taskType: 'paper_annotation' });
  assert.equal(longTask.status,'ready');
  assert.equal(longTask.passageCount,paragraphs.length);
  const taskPath = path.join(large.bridge.folder,'tasks',longTask.taskID + '.json');
  const stored = await large.disk.readJSON(taskPath);
  assert.equal(stored.packet.passages,undefined);
  assert.ok(Buffer.byteLength(JSON.stringify({ ...stored, packet: { ...stored.packet, passages: paragraphs } })) > large.bridge.maxBytes);
  await large.bridge.stop();
  const reopened = await fixture(large.root);
  await reopened.bridge.start();
  const lastPage = await reopened.bridge.dispatch('si_read_passages',{ taskID: longTask.taskID, offset: 999 });
  assert.deepEqual(copy(lastPage.passages),[paragraphs[999]]);
  console.log('Codex bridge passed: real-disk transport, selection scope, asynchronous preparation, pagination, source links, deadlines, UUID and size limits, idempotent versions, restart, capacity, cancellation, independent heartbeat, and committed-item receipts after disk failure.');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  for (const f of fixtures) await f.bridge.stop();
  for (const root of new Set(fixtures.map(f => f.root))) {
    const absolute = path.resolve(root), parent = path.resolve(os.tmpdir());
    assert.equal(path.dirname(absolute), parent); assert.ok(path.basename(absolute).startsWith('si-codex-bridge-test-'));
    await fsp.rm(absolute, { recursive: true, force: true });
  }
});
