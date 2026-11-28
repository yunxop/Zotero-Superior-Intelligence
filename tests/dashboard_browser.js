const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
let chromium;
try { ({ chromium } = require('playwright')); }
catch (_) { console.log('Skipping dashboard_browser.js: playwright not installed in environment.'); process.exit(0); }

const source = name => fs.readFileSync(path.join(__dirname, '../plugin_src/chrome/content/scripts', name), 'utf8');
const dashboardHTML = '<!doctype html><meta charset="utf-8"><style>body{margin:0}</style>' +
  fs.readFileSync(path.join(__dirname, '../plugin_src/chrome/content/dashboard.xhtml'), 'utf8')
    .replace(/<\?[\s\S]*?\?>/g, '').replace(/<script[^>]*\/>/g, '').replace(/html:/g, '')
    .replace(/\s+xmlns(?::\w+)?="[^"]*"/g, '').replace(/<(\/?)(window|vbox|groupbox)\b/g, '<$1div');

(async () => {
  let browser;
  const launchOptions = { headless: true };
  if (process.env.CHROME_PATH) launchOptions.executablePath = process.env.CHROME_PATH;
  else if (fs.existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe')) launchOptions.executablePath = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  try { browser = await chromium.launch(launchOptions); }
  catch (error) { console.log('Skipping dashboard_browser.js: browser launch failed (' + error.message + ')'); process.exit(0); }
  try {
    const page = await browser.newPage({ viewport: { width: 880, height: 1100 }, deviceScaleFactor: 1 });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent('<!doctype html><style>body{margin:0}iframe{display:block;width:100%;height:1100px;border:0}</style>');
    await page.evaluate(() => {
      window.prefs = new Map([['extensions.zoteromineru.paperSummaryPrompt', '原有综合自定义提示词']]);
      window.selected = [12]; window.operations = []; window.notes = [];
      window.bridgeState = { enabled: false, folder: 'C:\\Zotero\\si-codex-bridge', tasks: [] };
      window.bridgeReads = 0; window.bridgeError = ''; window.bridgeOpened = '';
      window.Zotero = {
        Prefs: { get: key => prefs.get(key), set: (key, value) => prefs.set(key, value) },
        Items: { get: id => [12, 14].includes(id) ? { id, isAttachment: () => true,
          attachmentFilename: id === 12 ? 'Modelling accumulation of high altitude Himalayan glacier.pdf' : 'Newly selected paper.pdf',
          getField: () => `Paper ${id}` } : null }, logError() {}
      };
    });
    for (const name of ['error_utils.js', 'llm_client.js', 'paper_annotation.js', 'codex_reading.js', 'main.js']) await page.addScriptTag({ content: source(name) });
    await page.evaluate(() => {
      const app = Zotero.MinerUAI;
      Object.assign(app, {
        getSelectedItemIDs: () => selected,
        getConfig: () => ({ llmSlot: 1, llmModel: 'test-model', llmThinking: false, llmMaxTokens: 8192 }),
        getProfiles: () => [{ name: '测试模型', model: 'test-model' }],
        getHighlightRules: () => '高亮原文规则',
        getCodexBridgeStatus: async () => { bridgeReads++; if (bridgeError) throw Error(bridgeError); return bridgeState; },
        setCodexBridgeEnabled: async enabled => { if (bridgeError) throw Error(bridgeError); bridgeState = { ...bridgeState, enabled }; return bridgeState; },
        openCodexBridgeResult: async taskID => { bridgeOpened = taskID; },
        renderMarkdown: (node, text) => { node.textContent = text; },
        summarizeItem: (item, type, progress, config, prompt, { signal }) => new Promise((resolve, reject) => {
          operations.push({ itemID: item.id, type, prompt, signal, progress, resolve: markdown => resolve({ markdown, targetItem: item }), reject });
          progress('正在分析全文第 1 / 2 段…');
          signal.addEventListener('abort', () => { const error = Error('paused'); error.name = 'AbortError'; reject(error); }, { once: true });
        }),
        saveSummary: async result => { notes.push(result); return { id: 100 + notes.length }; }
      });
    });
    let sequence = 0;
    const open = async () => {
      const name = 'dashboard-' + (++sequence);
      await page.evaluate(({ name, html }) => {
        const iframe = document.createElement('iframe'); iframe.name = name; iframe.srcdoc = html; document.body.append(iframe);
      }, { name, html: dashboardHTML });
      const frame = await (async () => {
        for (let i = 0; i < 50; i++) {
          const candidate = page.frame({ name });
          if (candidate) { await candidate.waitForLoadState(); return candidate; }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw Error('Dashboard iframe did not load');
      })();
      await frame.evaluate(() => {
        window.Zotero = parent.Zotero; window.modalOpens = 0;
        window.bridgeTimers = new Set();
        const startTimer = window.setInterval.bind(window), stopTimer = window.clearInterval.bind(window);
        window.setInterval = (callback, delay) => { const id = startTimer(callback, delay); bridgeTimers.add(id); return id; };
        window.clearInterval = id => { bridgeTimers.delete(id); stopTimer(id); };
        const show = HTMLDialogElement.prototype.showModal;
        HTMLDialogElement.prototype.showModal = function () { window.modalOpens++; return show.call(this); };
      });
      await frame.addScriptTag({ content: source('dashboard.js') });
      await frame.evaluate(() => window.dispatchEvent(new Event('load')));
      return frame;
    };
    const close = async frame => {
      await frame.evaluate(() => window.dispatchEvent(new Event('unload')));
      assert.equal(await frame.evaluate(() => bridgeTimers.size), 0, 'closing the dashboard clears bridge polling');
      await page.evaluate(name => document.querySelector(`iframe[name="${name}"]`).remove(), frame.name());
      assert.equal(await page.evaluate(() => Zotero.MinerUAI.dashboardSubscribers.size), 0);
    };
    const finish = async (index, markdown) => page.evaluate(async ({ index, markdown }) => {
      operations[index].resolve(markdown); await Zotero.MinerUAI.dashboardRun;
    }, { index, markdown });

    let frame = await open();
    await frame.locator('#si-codex-panel > summary').click();
    await frame.locator('#si-codex-bridge-enable').click();
    await frame.waitForFunction(() => document.getElementById('si-codex-bridge-status').textContent.includes('已启用'));
    assert.equal(await frame.locator('#si-codex-bridge-folder').inputValue(), 'C:\\Zotero\\si-codex-bridge');
    assert.equal(await frame.locator('#si-codex-bridge-folder').getAttribute('readonly'), 'readonly');
    await page.evaluate(() => {
      bridgeState.tasks = [
        { taskID: 'prepared', title: '正在准备的论文', taskType: 'paper_summary', status: 'preparing' },
        { taskID: 'ready', title: '等待读取的论文', taskType: 'table_summary', status: 'ready' },
        { taskID: 'done', title: '<img src=x onerror=alert(1)>', taskType: 'paper_annotation', status: 'completed', result: { itemID: 31, kind: 'attachment' }, text: 'PRIVATE_PAPER_BODY' },
        { taskID: 'failed', title: '失败论文', taskType: 'paper_summary', status: 'failed', error: '<b>本地读取失败</b>' }
      ];
    });
    await frame.locator('#si-codex-bridge-refresh').click();
    await frame.waitForFunction(() => document.querySelectorAll('#si-codex-bridge-tasks .si-task-row').length === 4);
    assert.match(await frame.locator('#si-codex-bridge-tasks').textContent(), /准备中.*等待 Codex 阅读.*已完成.*失败/s);
    assert.equal(await frame.locator('#si-codex-bridge-tasks img, #si-codex-bridge-tasks b').count(), 0, 'task text is never interpreted as markup');
    assert.doesNotMatch(await frame.locator('#si-codex-bridge-tasks').textContent(), /PRIVATE_PAPER_BODY/);
    await frame.locator('#si-codex-bridge-tasks').getByRole('button', { name: '打开结果' }).click();
    assert.equal(await page.evaluate(() => bridgeOpened), 'done');
    await page.evaluate(() => { bridgeError = '无法读取连接目录'; });
    await frame.locator('#si-codex-bridge-refresh').click();
    await frame.waitForFunction(() => document.getElementById('si-codex-bridge-status').textContent.includes('无法读取'));
    assert.equal(await frame.locator('#si-codex-bridge-refresh').isDisabled(), false);
    await page.evaluate(() => { bridgeError = ''; });
    await frame.locator('#si-codex-bridge-disable').click();
    await frame.waitForFunction(() => document.getElementById('si-codex-bridge-status').textContent.includes('已停用'));
    assert.equal(await page.evaluate(() => bridgeState.enabled), false);
    if (process.env.SI_UI_SCREENSHOT) {
      fs.mkdirSync(path.dirname(process.env.SI_UI_SCREENSHOT), { recursive: true });
      await frame.locator('#si-codex-panel').screenshot({ path: process.env.SI_UI_SCREENSHOT });
    }
    await frame.locator('#si-codex-panel > summary').click();
    assert.equal(await frame.locator('#si-summary-dialog').evaluate(node => node.open), false);
    assert.deepEqual(await frame.locator('#si-prompt-preset option').evaluateAll(options => options.map(option => option.value)), ['general', 'mechanism', 'methods', 'critical']);
    assert.equal(await frame.locator('#si-summary-prompt').inputValue(), '原有综合自定义提示词');
    await frame.locator('#si-prompt-preset').selectOption('mechanism');
    assert.match(await frame.locator('#si-summary-prompt').inputValue(), /机制与证据链/);
    await frame.locator('#si-summary-prompt').fill('机制角度的自定义内容'); await frame.locator('#si-prompt-save').click();
    await frame.locator('#si-prompt-preset').selectOption('methods');
    await frame.locator('#si-summary-prompt').fill('方法角度的未保存草稿');
    await frame.locator('#si-prompt-preset').selectOption('critical');
    assert.match(await frame.locator('#si-summary-prompt').inputValue(), /有效性与偏倚检查/);
    await frame.locator('#si-prompt-preset').selectOption('methods');
    assert.equal(await frame.locator('#si-summary-prompt').inputValue(), '方法角度的未保存草稿');
    await frame.locator('#si-prompt-save').click();
    await frame.locator('#si-prompt-preset').selectOption('mechanism');
    assert.equal(await frame.locator('#si-summary-prompt').inputValue(), '机制角度的自定义内容');
    await frame.locator('#si-prompt-reset').click();
    assert.match(await frame.locator('#si-summary-prompt').inputValue(), /机制与证据链/);
    await frame.locator('#si-prompt-preset').selectOption('methods');
    assert.equal(await frame.locator('#si-summary-prompt').inputValue(), '方法角度的未保存草稿');
    await frame.locator('#si-summary-type').selectOption('table_summary');
    assert.equal(await frame.locator('#si-prompt-preset-box').isVisible(), false);
    await frame.locator('#si-summary-type').selectOption('auto_highlight');
    assert.equal(await frame.locator('#si-prompt-preset-box').isVisible(), false);
    assert.equal(await frame.locator('#si-summary-prompt').getAttribute('readonly'), '');
    await frame.locator('#si-summary-type').selectOption('paper_summary');
    await frame.locator('#si-summary-prompt').fill('本次方法分析的独立提示词');
    await frame.locator('#si-summary').click();
    await page.waitForFunction(() => operations.length === 1);
    assert.equal(await frame.locator('#si-prompt-preset').isDisabled(), true);
    assert.equal(await frame.evaluate(() => modalOpens), 1);
    await frame.locator('#si-summary-dialog-close').click();
    await finish(0, '第一次总结已保存');
    assert.equal(await frame.locator('#si-summary-dialog').evaluate(node => node.open), false);
    assert.equal(await frame.evaluate(() => modalOpens), 1, 'completion must not reopen a dismissed modal');
    assert.match(await frame.locator('#si-job-message').textContent(), /总结已完成/);
    await frame.locator('#si-job-details').click();
    assert.equal(await frame.evaluate(() => modalOpens), 2);
    await frame.locator('#si-summary-dialog-close').click();
    await close(frame);

    await page.evaluate(() => { selected = [14]; Zotero.MinerUAI.saveLastSummaryType('table_summary'); Zotero.MinerUAI.setSummaryPromptPreset('critical'); });
    frame = await open();
    assert.equal(await frame.evaluate(() => modalOpens), 0, 'replaying a completed job must never open a modal');
    assert.equal(await frame.locator('#mineru-selected-item').textContent(), 'Newly selected paper.pdf');
    assert.equal(await frame.locator('#si-summary-type').inputValue(), 'table_summary');
    assert.equal(await frame.locator('#si-prompt-preset').inputValue(), 'critical');
    assert.equal(await frame.locator('#mineru-dashboard-result').textContent(), '第一次总结已保存');
    await frame.locator('#si-summary-type').selectOption('paper_summary');
    assert.match(await frame.locator('#si-summary-prompt').inputValue(), /有效性与偏倚检查/);
    await frame.locator('#si-prompt-preset').selectOption('methods');
    assert.equal(await frame.locator('#si-summary-prompt').inputValue(), '方法角度的未保存草稿', 'saved per-preset prompt must survive a new window');
    await frame.locator('#si-summary-prompt').fill('暂停续跑必须保留的原始提示词');
    await frame.locator('#si-summary').click(); await page.waitForFunction(() => operations.length === 2);
    await frame.locator('#si-summary-dialog-close').click(); await close(frame);
    await page.evaluate(() => {
      selected = [12]; Zotero.MinerUAI.setSummaryPromptPreset('critical');
      Zotero.MinerUAI.saveSummaryPrompt('paper_summary', '稍后使用的另一套方法提示词', 'methods');
      operations[1].progress('关闭窗口后继续分析第 2 段');
    });
    frame = await open();
    assert.equal(await frame.evaluate(() => modalOpens), 0, 'replaying a running job must not block the dashboard');
    assert.equal(await frame.locator('#si-prompt-preset').isDisabled(), true);
    assert.equal(await frame.locator('#si-prompt-preset').inputValue(), 'methods');
    assert.equal(await frame.locator('#mineru-selected-item').textContent(), 'Newly selected paper.pdf');
    assert.equal(await frame.locator('#si-summary-prompt').inputValue(), '暂停续跑必须保留的原始提示词');
    assert.match(await frame.locator('#si-job-message').textContent(), /第 2 段/);
    await frame.locator('#si-batch-stop').click();
    await page.evaluate(() => Zotero.MinerUAI.dashboardRun);
    assert.equal(await frame.evaluate(() => modalOpens), 0);
    await frame.getByRole('tab', { name: '文献任务' }).click();
    await frame.locator('.si-task-history > summary').click();
    await frame.locator('#si-task-history-list button').filter({ hasText: '继续任务' }).first().click();
    assert.equal(await frame.locator('#si-tab-analysis').getAttribute('aria-selected'), 'true');
    await page.waitForFunction(() => operations.length === 3);
    assert.equal(await page.evaluate(() => operations[2].prompt), '暂停续跑必须保留的原始提示词');
    assert.equal(await page.evaluate(() => Zotero.MinerUAI.getSummaryPrompt('paper_summary', 'methods')), '稍后使用的另一套方法提示词');
    await frame.locator('#si-summary-dialog-close').click();
    await finish(2, '续跑后完成的总结'); await close(frame);

    // A fresh completed view preserves the chosen angle, has no dark backdrop,
    // and remains within a typical 880px-wide Zotero dialog.
    await page.evaluate(() => { selected = [12]; Zotero.MinerUAI.setSummaryPromptPreset('critical'); });
    frame = await open();
    assert.equal(await frame.evaluate(() => modalOpens), 0);
    assert.equal(await frame.locator('#si-prompt-preset').inputValue(), 'critical');
    assert.equal(await frame.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await close(frame);

    await page.evaluate(() => {
      selected = [12, 14];
      SIPaperAnnotation.create = async (item, prompt, config) => {
        window.annotationRequest = { item: item.id, prompt, maxTokens: config.llmMaxTokens };
        return { attachmentID: 311 };
      };
      Zotero.MinerUAI.openPaperAnnotation = async id => { window.openedAttachment = id; };
    });
    frame = await open();
    await frame.locator('#si-summary-type').selectOption('paper_annotation');
    assert.equal(await frame.getByRole('tabpanel').count(), 1);
    assert.equal(await frame.locator('#si-annotation-course').count(), 0);
    assert.match(await frame.locator('#si-summary-prompt').inputValue(), /逐段意译/);
    assert.equal(await frame.locator('#si-summary').isDisabled(), true);
    await frame.locator('#si-selection-list input').last().uncheck();
    await frame.locator('#si-summary-prompt').fill('重点分析样本选择。');
    await frame.locator('#si-prompt-save').click();
    await frame.locator('#si-tab-analysis').press('End');
    assert.equal(await frame.locator('#si-tab-settings').getAttribute('aria-selected'), 'true');
    assert.equal(await frame.locator('#si-output-limit').inputValue(), '16384');
    assert.equal(await frame.locator('#si-panel-analysis').isHidden(), true);
    await frame.locator('#si-tab-tools').click();
    assert.match(await frame.locator('#si-extract-selection').textContent(), /Modelling accumulation/);
    await frame.locator('#si-tab-analysis').click();
    assert.equal(await frame.locator('#si-summary-prompt').inputValue(), '重点分析样本选择。');
    await close(frame);
    frame = await open();
    assert.equal(await frame.locator('#si-summary-prompt').inputValue(), '重点分析样本选择。');
    await frame.locator('#si-prompt-reset').click();
    assert.match(await frame.locator('#si-summary-prompt').inputValue(), /逐段意译/);
    await frame.locator('#si-selection-list input').last().uncheck();
    await frame.locator('#si-summary-prompt').fill('强调证据与结论的对应关系。');
    await frame.locator('#si-summary').click();
    await page.evaluate(() => Zotero.MinerUAI.dashboardRun);
    await frame.locator('#si-summary-dialog-close').click();
    await frame.locator('#si-prompt-reset').click();
    const screenshot = process.env.SI_DASHBOARD_SCREENSHOT || path.join(os.tmpdir(), 'si-dashboard-tabs.png');
    fs.mkdirSync(path.dirname(screenshot), { recursive: true });
    await frame.locator('#mineru-dashboard-content').screenshot({ path: screenshot });
    await frame.locator('#si-tab-tasks').click();
    await frame.getByRole('button', { name: '在 Zotero 中打开 HTML' }).click();
    assert.deepEqual(await page.evaluate(() => window.annotationRequest), { item: 12, prompt: '强调证据与结论的对应关系。', maxTokens: 16384 });
    assert.equal(await page.evaluate(() => window.openedAttachment), 311);
    assert.match(await frame.locator('#si-task-history-list').textContent(), /已保存 HTML 附件 · 双栏批注 HTML/);
    await close(frame);
    // A restarted dashboard can open the saved attachment from persistent history.
    await page.evaluate(() => { Zotero.MinerUAI.dashboardJob = null; window.openedAttachment = null; });
    frame = await open();
    await frame.locator('#si-tab-tasks').click();
    await frame.locator('.si-task-history > summary').click();
    await frame.getByRole('button', { name: '打开 HTML', exact: true }).click();
    assert.equal(await page.evaluate(() => window.openedAttachment), 311);
    await close(frame);
    await page.evaluate(() => {
      window.annotationCalls = [];
      SIPaperAnnotation.create = async (item, prompt, config, report, signal, options) => {
        annotationCalls.push({ item: item.id, prompt, maxTokens: config.llmMaxTokens });
        options.onAttachment(14);
        if (annotationCalls.length === 1) throw Error('second group failed');
        return { attachmentID: 312 };
      };
      Zotero.MinerUAI.startDashboardJob(JSON.stringify({ ids: [12], kind: 'summary', type: 'paper_annotation',
        config: { llmSlot: 1, llmThinking: false, llmMaxTokens: 4096 }, prompt: '续跑时保留的批注要求' }));
    });
    await page.evaluate(() => Zotero.MinerUAI.dashboardRun);
    const failedAnnotation = await page.evaluate(() => Zotero.MinerUAI.getSummaryTasks().items[0]);
    assert.equal(failedAnnotation.status, 'failed');
    assert.equal(failedAnnotation.itemID, 14, 'pin the actual PDF before failure');
    frame = await open();
    await frame.locator('#si-tab-tasks').click();
    await frame.locator('.si-task-history > summary').click();
    const failedRow = frame.locator('#si-task-history-list .si-task-row').filter({ hasText: '双栏批注 HTML' }).filter({ hasText: '失败' });
    await failedRow.getByRole('button', { name: '继续任务' }).click();
    await page.evaluate(() => Zotero.MinerUAI.dashboardRun);
    assert.deepEqual(await page.evaluate(() => window.annotationCalls), [
      { item: 12, prompt: '续跑时保留的批注要求', maxTokens: 4096 },
      { item: 14, prompt: '续跑时保留的批注要求', maxTokens: 4096 }
    ]);
    await close(frame);
    assert.deepEqual(errors, []);
    console.log('dashboard browser passed: tabs, task replay/resume, presets/drafts, editable HTML prompt and attachment opening');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
