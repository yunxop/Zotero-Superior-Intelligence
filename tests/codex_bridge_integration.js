// Exercise the real Python MCP process, file transport and plugin services.
// Zotero storage/PDF worker are local fixtures; no model or network is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'si-mcp-integration-'));
  const pdfPath = path.join(root, 'fixture.pdf');
  fs.writeFileSync(pdfPath, 'Synthetic PDF worker fixture');
  const items = new Map(), prefs = new Map();
  let nextID = 100, selectedID = null, editable = true;
  const parent = { id: 1, key: 'PARENT01', libraryID: 1, isRegularItem: () => true, isAttachment: () => false,
    getAttachments: () => [2], getField: () => 'Synthetic research paper' };
  const pdf = { id: 2, key: 'PDFKEY02', libraryID: 1, parentItemID: 1, attachmentContentType: 'application/pdf',
    isRegularItem: () => false, isAttachment: () => true, isTopLevelItem: () => false,
    getField: () => 'Research PDF', getFilePathAsync: async () => pdfPath };
  items.set(1, parent); items.set(2, pdf);
  const ctx = vm.createContext({ console, crypto, setTimeout, clearTimeout, AbortController,
    PathUtils: path,
    IOUtils: {
      makeDirectory: async p => fs.promises.mkdir(p, { recursive: true }),
      getChildren: async p => (await fs.promises.readdir(p)).map(name => path.join(p, name)),
      exists: async p => typeof p === 'string' && fs.existsSync(p),
      stat: async p => { const st = await fs.promises.lstat(p); return { type: st.isFile() ? 'regular' : 'directory', size: st.size, lastModified: st.mtimeMs }; },
      readJSON: async p => JSON.parse(await fs.promises.readFile(p, 'utf8')),
      writeJSON: async (p, value, opts = {}) => { await fs.promises.writeFile(opts.tmpPath || p, JSON.stringify(value)); if (opts.tmpPath) await fs.promises.rename(opts.tmpPath, p); },
      writeUTF8: async (p, value) => fs.promises.writeFile(p, value),
      remove: async p => fs.promises.rm(p, { force: true })
    },
    Zotero: {
      DataDirectory: { dir: root }, Items: { get: id => items.get(id) },
      Prefs: { get: key => prefs.get(key), set: (key, value) => prefs.set(key, value) },
      Libraries: { get: () => ({ libraryType: 'user', editable, filesEditable: true }) },
      getActiveZoteroPane: () => ({ getSelectedItems: () => [parent] }),
      getMainWindow: () => ({ ZoteroPane: { selectItem: async id => { selectedID = id; } }, focus() {} }),
      File: { getResourceAsync: async uri => fs.promises.readFile(path.join('plugin_src/chrome/content', uri.replace('chrome://zoteromineru/content/', '')), 'utf8') },
      Item: class {
        constructor(type) { assert.equal(type, 'note'); this.tags = []; }
        isNote() { return true; }
        addTag(tag) { if (!this.tags.includes(tag)) this.tags.push(tag); }
        setNote(html) { this.html = html; }
        async saveTx() { this.id = nextID++; items.set(this.id, this); }
      },
      logError() {}
    },
    fetch: () => { throw new Error('Network forbidden'); }
  });
  for (const name of ['error_utils', 'task_checkpoints', 'llm_client', 'vendor/katex.min', 'markdown_renderer',
    'auto_highlight', 'paper_content', 'paper_annotation', 'zotero_adapter', 'codex_reading', 'main', 'codex_bridge']) {
    vm.runInContext(fs.readFileSync(`plugin_src/chrome/content/scripts/${name}.js`, 'utf8'), ctx);
  }
  ctx.AutoHighlight.readPDF = async () => [
    { chars: [{ c: 'We measured temperature at 118 stations and observed significant warming.', paragraphBreakAfter: true }], label: '153' },
    { chars: [], label: '154' },
    { chars: [{ c: 'The limited study period prevents extrapolation to all regions.', paragraphBreakAfter: true }], label: '155' }
  ];
  const app = ctx.ZoteroMinerUAI, bridge = ctx.SICodexBridge;
  bridge.intervalMs = 10;
  let child;
  try {
    await app.setCodexBridgeEnabled(true);
    assert.equal(prefs.get('extensions.zoteromineru.codexBridgeEnabled'), true);
    child = spawn(process.env.PYTHON || 'python', ['bridge/si_codex_mcp.py', '--bridge-dir', bridge.folder], { stdio: ['pipe', 'pipe', 'pipe'] });
    const pending = new Map(); let sequence = 0, stderr = '';
    child.stderr.on('data', part => { stderr += part; });
    readline.createInterface({ input: child.stdout }).on('line', line => {
      const message = JSON.parse(line), receiver = pending.get(message.id);
      if (receiver) { pending.delete(message.id); receiver(message); }
    });
    const request = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timed out: ${method} ${stderr}`)); }, 15000);
      pending.set(id, value => { clearTimeout(timer); resolve(value); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    const call = async (name, args = {}, error = null) => {
      const response = await request('tools/call', { name, arguments: args });
      assert.equal(response.error, undefined, JSON.stringify(response));
      const payload = response.result.content[0].text;
      if (error) { assert.equal(response.result.isError, true); assert.match(payload, error); return; }
      assert.equal(response.result.isError, false, payload);
      return JSON.parse(payload);
    };
    const init = await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'integration', version: '1' } });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    assert.equal((await request('tools/list')).result.tools.length, 7);
    assert.equal((await call('si_status')).online, true);
    assert.equal((await call('si_get_selection')).items[0].itemID, 1);
    await call('si_prepare_reading', { itemID: 999, taskType: 'paper_summary' }, /当前/);
    const ready = async task => {
      for (let i = 0; i < 50; i++) {
        const state = await call('si_get_task', { taskID: task.taskID });
        if (state.status === 'ready') return state;
        assert.equal(state.status, 'preparing', state.error);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error('Preparation did not finish');
    };
    const task = await ready(await call('si_prepare_reading', { taskType: 'paper_summary', prompt: 'Explain evidence and limitations.' }));
    const first = await call('si_read_passages', { taskID: task.taskID, offset: 0, limit: 1 });
    assert.equal(first.passages[0].sources[0].page, 1);
    const last = await call('si_read_passages', { taskID: task.taskID, offset: first.nextOffset, limit: 1 });
    assert.equal(last.passages[0].sources[0].page, 3);
    assert.equal(last.nextOffset, null);
    assert.deepEqual(task.skippedPages.map(p => p.page), [2]);
    assert.match(task.sourceURI, /PDFKEY02/);
    const result = { ...task.resultFormat, markdown: 'Observed warming at **118 stations**; the limited study period restricts extrapolation.' };
    await call('si_submit_result', { taskID: task.taskID, result: { ...result, sourceHash: 'wrong' } }, /不匹配/);
    assert.equal(nextID, 100, 'invalid output cannot create a note');
    editable = false;
    await call('si_submit_result', { taskID: task.taskID, result }, /不允许/);
    editable = true;
    const saved = await call('si_submit_result', { taskID: task.taskID, result });
    assert.equal(saved.status, 'completed');
    const note = items.get(saved.result.itemID);
    assert.equal(note.parentID, 1);
    assert.ok(note.tags.includes('SI AI'));
    assert.match(note.html, /118 stations/);
    const duplicate = await call('si_submit_result', { taskID: task.taskID, result });
    assert.equal(duplicate.result.itemID, saved.result.itemID);
    assert.equal(nextID, 101);
    const revised = await call('si_submit_result', { taskID: task.taskID, result: { ...result, markdown: 'Revised interpretation with the original evidence retained.' } });
    assert.equal(revised.versions.length, 2);
    assert.notEqual(revised.result.itemID, saved.result.itemID);
    await app.openCodexBridgeResult(task.taskID);
    assert.equal(selectedID, revised.result.itemID);
    const aborted = new AbortController(); aborted.abort();
    await assert.rejects(app.importCodexPacket(bridge.tasks.get(task.taskID).packet, result, null, { signal: aborted.signal }), { name: "AbortError" });
    fs.appendFileSync(pdfPath, ' changed');
    await call('si_submit_result', { taskID: task.taskID, result }, /文件已变化/);
    assert.equal(nextID, 102);
    assert.equal((await call('si_list_tasks')).tasks.length, 1);
    await app.setCodexBridgeEnabled(false);
    assert.equal((await call('si_status')).online, false);
    await call('si_get_selection', {}, /disabled/);
    child.stdin.end();
    await new Promise(resolve => child.once('exit', resolve));
    assert.equal(stderr, '');
    console.log('MCP integration passed: real stdio/file transport, selected PDF, paged provenance, validation, AI-tagged save, versions, deduplication, stale PDF and disable.');
  } finally {
    child?.kill();
    await bridge.stop();
    await fs.promises.rm(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
