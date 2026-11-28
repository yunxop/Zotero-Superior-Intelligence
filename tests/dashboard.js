const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

async function run(fail = false, highlight = false, batch = false, incomplete = false) {
  const nodes = new Map();
  function node() {
    return { value: '', children: [], listeners: {}, open: false,
      append(...children) { this.children.push(...children); },
      replaceChildren() { this.children = []; }, dataset: {}, style: {},
      addEventListener(name, fn) { this.listeners[name] = fn; }, setAttribute() {},
      showModal() { this.open = true; }, close() { this.open = false; }, focus() {}, select() { this.selected = true; }
    };
  }
  const doc = { getElementById(id) { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); }, createElementNS: node };
  let load, release, located, tracked, saved, lastUpdate;
  const unload = [], intervals = new Map(); let nextTimer = 1;
  const Zotero = { Prefs: { get() {}, set() {} }, Items: { get: id => id ? ({ id, getField: () => 'Paper' }) : null }, logError() {} };
  const background = vm.createContext({ AbortController, Zotero, setTimeout, clearTimeout });
  vm.runInContext(fs.readFileSync('plugin_src/chrome/content/scripts/codex_reading.js', 'utf8'), background);
  vm.runInContext(fs.readFileSync('plugin_src/chrome/content/scripts/main.js', 'utf8'), background);
  const app = background.ZoteroMinerUAI;
  Object.assign(app, {
    describeError: error => error?.message || error?.name || String(error || "底层组件未提供错误详情"),
    getSummaryTasks: () => ({ totals: { created: 1, completed: 1, failed: 0, interrupted: 0 }, items: [{ title: 'Paper', status: 'completed', itemID: 3, durationMs: 65000, createdAt: new Date().toISOString() }] }),
    getHighlightRules: () => '高亮规则',
    highlightItem: async (_item, progress) => { progress('正在核对原文'); await new Promise(resolve => { release = resolve; }); if (fail) return JSON.stringify({ ok: false, error: '失败阶段：正在核对原文\n原因：底层组件未提供错误详情' }); return JSON.stringify({ ok: true, result: { count: 1, percent: '8.0', highlights: [{ text: 'Original sentence.', category: '结论', pageLabel: '1', color: '#ffd400' }] } }); },
    getSummaryPrompt: () => '提示词', getSelectedItem: () => ({ id: 3, getField: () => 'Paper' }),
    getSelectedItemIDs: () => batch ? [3, 4] : [3],
    runBatch: async (ids, type, config, prompt, emit, stop) => {
      assert.deepEqual(Array.from(ids), [3, 4]);
      emit(JSON.stringify({ kind: 'progress', itemID: 3, index: 1, total: 2, title: 'Paper', message: '正在批处理' }));
      await new Promise(resolve => { release = resolve; });
      const stopped = stop();
      emit(JSON.stringify({ kind: 'item', itemID: 3, title: 'Paper', status: 'completed', message: '完成', result: { markdown: 'Summary' } }));
      emit(JSON.stringify({ kind: 'item', itemID: 4, title: 'Other', status: stopped ? 'stopped' : 'failed', message: stopped ? '未执行' : '失败' }));
      return JSON.stringify({ completed: 1, failed: stopped ? 0 : 1, skipped: 0, stopped: stopped ? 1 : 0 });
    },
    getConfig: () => ({ llmSlot: 1 }), getProfiles: () => [{ name: 'Model' }], activeProfile: () => 1,
    saveSummaryPrompt() {}, startSummaryTask(task) { tracked = task; return 'task'; }, updateSummaryTask(_id, change) { lastUpdate=change; },
    summarizeItem: async (_item, _type, progress) => { progress('正在分析全文第 1 / 2 段…'); await new Promise(resolve => { release = resolve; }); if (fail) throw new Error('测试失败'); return { markdown: '总结', incomplete }; },
    renderMarkdown() {}, saveSummary: async result => { saved=result;return { id: 9 }; }, locateSummaryTask: async (task) => { located = task.itemID; }
  });
  let copied, clipboardFails = false;
  app.codexReading = async (_id, action, prompt, type) => `${action}:${type}:${prompt}`;
  let bridge = { enabled: false, folder: 'C:\\Zotero\\si-codex-bridge', tasks: [] }, bridgeError, bridgeOpened, bridgeReads = 0;
  app.getCodexBridgeStatus = async () => { bridgeReads++; if (bridgeError) throw Error(bridgeError); return bridge; };
  app.setCodexBridgeEnabled = async enabled => { if (bridgeError) throw Error(bridgeError); bridge = { ...bridge, enabled }; return bridge; };
  app.openCodexBridgeResult = async taskID => { bridgeOpened = taskID; };
  vm.runInNewContext(fs.readFileSync('plugin_src/chrome/content/scripts/dashboard.js', 'utf8'), {
    navigator: { clipboard: { writeText: async text => { if (clipboardFails) throw Error('denied'); copied = text; } } },
    window: { addEventListener(name, fn) { if (name === 'load') load = fn; if (name === 'unload') unload.push(fn); },
      setInterval(fn, delay) { assert.equal(delay, 3000); const id = nextTimer++; intervals.set(id, fn); return id; },
      clearInterval(id) { intervals.delete(id); } }, document: doc, Zotero
  });
  load();
  await new Promise(resolve => setImmediate(resolve));
  if (!fail && !highlight && !batch && !incomplete) {
    assert.match(nodes.get('si-codex-bridge-status').textContent, /已停用/);
    await nodes.get('si-codex-bridge-enable').listeners.click();
    assert.equal(bridge.enabled, true); assert.equal(nodes.get('si-codex-bridge-enable').disabled, true);
    await nodes.get('si-codex-bridge-copy').listeners.click(); assert.equal(copied, bridge.folder);
    clipboardFails = true; await nodes.get('si-codex-bridge-copy').listeners.click(); clipboardFails = false;
    assert.equal(nodes.get('si-codex-bridge-folder').selected, true);
    assert.match(nodes.get('si-codex-bridge-status').textContent, /Ctrl\+C/);
    bridge.tasks = ['preparing', 'ready', 'completed', 'failed'].map((state, i) => ({ taskID: 'bridge-' + i,
      title: '<img onerror=alert(1)>', taskType: 'paper_summary', status: state, error: state === 'failed' ? '读取失败' : '',
      result: state === 'completed' ? { itemID: 91, kind: 'note' } : null, text: 'PRIVATE_SOURCE' }));
    await nodes.get('si-codex-bridge-refresh').listeners.click();
    const rows = nodes.get('si-codex-bridge-tasks').children;
    assert.equal(rows.length, 4); assert.match(rows[0].children[1].textContent, /准备中/);
    assert.match(rows[1].children[1].textContent, /等待 Codex/);
    assert.equal(rows[0].children[0].textContent, '<img onerror=alert(1)>');
    assert.equal(rows[3].children[2].textContent, '读取失败');
    await rows[2].children[2].listeners.click(); assert.equal(bridgeOpened, 'bridge-2');
    bridge.tasks[2].storageWarning = '结果已保存，但回执写入失败';
    await nodes.get('si-codex-bridge-refresh').listeners.click();
    assert.equal(nodes.get('si-codex-bridge-tasks').children[2].children[2].textContent, bridge.tasks[2].storageWarning);
    bridgeError = '本地目录不可写'; await nodes.get('si-codex-bridge-disable').listeners.click();
    assert.equal(bridge.enabled, true); assert.match(nodes.get('si-codex-bridge-status').textContent, /目录不可写/);
    bridgeError = null; await nodes.get('si-codex-bridge-disable').listeners.click(); assert.equal(bridge.enabled, false);
    const reads = bridgeReads;
    for (const poll of intervals.values()) poll(); await Promise.resolve();
    assert.equal(bridgeReads, reads, 'collapsed panel does not poll');
    nodes.get('si-codex-panel').open = true;
    for (const poll of intervals.values()) poll(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(bridgeReads, reads + 1, 'expanded panel polls');
  }
  if (!batch) {
    for (const type of ['paper_summary', 'table_summary', 'paper_annotation']) {
      nodes.get('si-summary-type').value = type;
      nodes.get('si-summary-type').listeners.change();
      nodes.get('si-summary-prompt').value = '我的阅读要求';
      await nodes.get('si-codex-copy').listeners.click();
      assert.equal(copied, `copy:${type}:我的阅读要求`);
      assert.match(nodes.get('si-codex-status').textContent, /已复制/);
    }
    clipboardFails = true;
    await nodes.get('si-codex-copy').listeners.click();
    assert.match(nodes.get('si-codex-status').textContent, /Ctrl\+C/);
    assert.equal(nodes.get('si-codex-prompt').selected, true);
    nodes.get('si-summary-type').value = 'paper_summary';
    nodes.get('si-summary-type').listeners.change();
    assert.equal(nodes.get('si-codex-prompt').hidden, true);
  }
  if (highlight) {
    nodes.get('si-summary-type').value = 'auto_highlight';
    nodes.get('si-summary-type').listeners.change();
    assert.equal(nodes.get('si-summary-prompt').readOnly, true);
    assert.equal(nodes.get('si-highlight-legend').hidden, false);
    assert.equal(nodes.get('si-summary').textContent, '为所选文献添加高亮');
  }
  const row = nodes.get('si-task-history-list').children[0];
  assert.match(row.children[1].textContent, /1 分 5 秒/);
  await row.children[0].listeners.click();
  assert.equal(located, 3);
  if (batch) {
    nodes.get('si-selection-none').listeners.click();
    assert.equal(nodes.get('si-summary').disabled, true);
    nodes.get('si-selection-all').listeners.click();
    assert.match(nodes.get('si-summary').textContent, /2 篇/);
    nodes.get('si-summary').listeners.click();
    for (let i = 0; !release && i < 30; i++) await Promise.resolve();
    assert.equal(nodes.get('si-selection-refresh').disabled, true);
    assert.equal(nodes.get('si-batch-stop').hidden, false);
    if (fail) nodes.get('si-batch-stop').listeners.click();
    release(); await app.dashboardRun;
    assert.equal(nodes.get('si-summary-dialog-title').textContent, fail ? '批处理已停止' : '批处理已结束');
    assert.equal(nodes.get('mineru-dashboard-result').children.length, 2);
    assert.equal(nodes.get('si-batch-stop').hidden, true);
    assert.equal(nodes.get('si-selection-refresh').disabled, false);
    assert.equal(nodes.get('si-summary').disabled, false);
    for (const fn of unload) fn(); assert.equal(intervals.size, 0, 'unload clears polling');
    return;
  }
  nodes.get('si-summary').listeners.click();
  for (let i = 0; !release && i < 30; i++) await Promise.resolve();
  assert.equal(nodes.get('si-summary-dialog').open, true);
  assert.match(nodes.get('si-summary-dialog-hint').textContent, /任务会继续运行/);
  assert.equal(nodes.get('si-summary').disabled, true);
  assert.equal(tracked.itemID, 3);
  assert.match(nodes.get('si-summary-progress').textContent, highlight ? /正在核对原文/ : /第 1 \/ 2 段/);
  nodes.get('si-summary-dialog-close').listeners.click();
  assert.equal(nodes.get('si-summary-dialog').open, false);
  release(); await app.dashboardRun;
  assert.equal(nodes.get('si-summary-dialog').open, false, 'completion must respect the dismissed progress dialog');
  assert.match(nodes.get('si-job-message').textContent, /完成|失败/);
  nodes.get('si-job-details').listeners.click();
  assert.equal(nodes.get('si-summary-dialog').open, true);
  assert.equal(nodes.get('si-summary').disabled, false);
  assert.equal(nodes.get('si-summary-dialog-title').textContent, incomplete ? '未完成 · 部分结果已保存' : (highlight ? '文献高亮' : '总结') + (fail ? '失败' : '已完成'));
  if(incomplete) { assert.equal(saved.incomplete,true);assert.equal(lastUpdate.status,'interrupted');assert.equal(lastUpdate.noteID,9); }
  assert.match(nodes.get('si-summary-dialog-hint').textContent, fail ? /任务已停止/ : /任务已结束/);
  assert.doesNotMatch(nodes.get('si-summary-dialog-hint').textContent, /继续运行/);
  if (highlight && fail) assert.match(nodes.get('si-summary-progress').textContent, /失败阶段：正在核对原文\n原因：底层组件未提供错误详情/);
  if (highlight && !fail) assert.match(nodes.get('mineru-dashboard-result').children[0].textContent, /已添加 1 条高亮/);
  const readsBeforeUnload = bridgeReads;
  for (const fn of unload) fn(); assert.equal(intervals.size, 0, 'unload clears polling');
  await nodes.get('si-codex-bridge-refresh').listeners.click(); assert.equal(bridgeReads, readsBeforeUnload, 'disposed view does not refresh');
}
(async () => { await run(); await run(true); await run(false, true); await run(true, true); await run(false, false, true); await run(true, false, true); await run(false,false,false,true); console.log('dashboard interaction tests passed'); })().catch(error => { console.error(error); process.exitCode = 1; });
