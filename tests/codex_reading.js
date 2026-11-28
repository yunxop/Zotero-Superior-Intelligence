const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const disk = new Map(), items = new Map();
const parent = { id: 1, libraryID: 1, getField: () => 'Paper', isAttachment: () => false,
  isRegularItem: () => true, getAttachments: () => [...items.values()].filter(i => i.parentItemID === 1 && i.isAttachment?.()).map(i => i.id) };
const pdf = { id: 2, libraryID: 1, key: 'ABCDEFGH', parentItemID: 1, isAttachment: () => true,
  isRegularItem: () => false, isTopLevelItem: () => false, attachmentContentType: 'application/pdf',
  getFilePathAsync: async () => 'paper.pdf', getField: () => 'Paper PDF' };
const standalone = { ...pdf, id: 3, key: 'STANDPDF', parentItemID: null, isTopLevelItem: () => true };
items.set(1, parent);
items.set(2, pdf);
items.set(3, standalone);
const htmlParents = [];
let serialKey = 0, failReceipt = false;
let saves = 0, scanned = false, editable = true, filesEditable = true, htmlSaves = 0;
const ctx = vm.createContext({ console, Zotero: {
  DataDirectory: { dir: '/data' }, Items: { get: id => items.get(id),
    getByLibraryAndKey: (libraryID, key) => [...items.values()].find(item => item.libraryID === libraryID && item.key === key),
    getAll: async () => [...items.values()].filter(item => !item.parentItemID) },
  DataObjectUtilities: { generateKey: () => String(++serialKey).padStart(8, 'A') },
  Libraries: { get: () => ({ editable, filesEditable, libraryType: 'user' }) },
  File: { getResourceAsync: async uri => fs.readFileSync(uri.replace('chrome://zoteromineru/content/', 'plugin_src/chrome/content/'), 'utf8') }
}, PathUtils: { join: (...p) => p.join('/') }, IOUtils: {
  makeDirectory: async () => {}, exists: async p => { assert.equal(typeof p, 'string'); return disk.has(p); }, stat: async () => ({ size: 100 }),
  writeJSON: async (p, v) => {
    if (failReceipt && v.importedHash && !v.pendingImport) throw Error('simulated receipt write failure');
    disk.set(p, JSON.parse(JSON.stringify(v)));
  },
  readJSON: async p => JSON.parse(JSON.stringify(disk.get(p)))
}, AutoHighlight: { readPDF: async () => [{ chars: scanned ? [] : [{ c: 'Paper text' }] }] },
SIPaperAnnotation: { cleanPDF: () => ({ text: 'Paper text', ranges: [{ page: 1 }] }) },
ZoteroAdapter: {
  createChildNote: async (_target, _title, _md, { itemKey }) => { saves++; const note = { id: 100, key: itemKey, libraryID: 1, parentID: 1, isNote: () => true }; items.set(100, note); return note; },
  saveHTMLAttachment: async (html, _title, htmlParent, libraryID, _signal, name) => {
    assert.ok(!htmlParent || htmlParent.isRegularItem(), 'HTML attachments require a regular parent or no parent');
    htmlParents.push(htmlParent); htmlSaves++; disk.set('/saved.html', html);
    const item = { id: 100 + htmlSaves, libraryID, parentItemID: htmlParent?.id || null,
    attachmentFilename: name + '.html', attachmentContentType: 'text/html', isAttachment: () => true, getFilePathAsync: async () => '/saved.html' }; items.set(item.id, item); return item; }
}, fetch: () => { throw Error('Network forbidden'); } });
const saveMethods = ctx.ZoteroAdapter;
vm.runInContext(fs.readFileSync('plugin_src/chrome/content/scripts/zotero_adapter.js', 'utf8'), ctx);
Object.assign(ctx.ZoteroAdapter, saveMethods);
for (const file of ['error_utils.js', 'task_checkpoints.js', 'llm_client.js', 'codex_reading.js', 'main.js']) vm.runInContext(fs.readFileSync(`plugin_src/chrome/content/scripts/${file}`, 'utf8'), ctx);
(async () => {
  const app = ctx.ZoteroMinerUAI;
  const message = await app.codexReading(1, 'export', 'Analyze');
  assert.match(message, /source.json/);
  const source = disk.get('/data/si-codex-reading/1-ABCDEFGH.source.json');
  assert.equal(source.prompt, 'Analyze');
  assert.equal(source.text, 'Paper text');
  await assert.rejects(app.codexReading(1, 'import'), /还没有阅读结果/);
  disk.set(source.resultPath, { ...source.resultFormat, markdown: 'Analysis', attachmentKey: 'WRONG' });
  await assert.rejects(app.codexReading(1, 'import'), /不匹配/);
  disk.set(source.resultPath, { ...source.resultFormat, markdown: 'Analysis' });
  editable = false;
  await assert.rejects(app.codexReading(1, 'import'), /不允许/);
  editable = true;
  failReceipt = true;
  assert.match(await app.codexReading(1, 'import'), /已保存.*回执未能写入/);
  // A fresh plugin instance recovers the previously committed item from disk.
  for (const file of ['codex_reading.js','main.js']) vm.runInContext(fs.readFileSync('plugin_src/chrome/content/scripts/' + file,'utf8'), ctx);
  failReceipt = false;
  assert.match(await ctx.ZoteroMinerUAI.codexReading(pdf.id, 'import'), /无需重复/);
  assert.match(await app.codexReading(1, 'import'), /无需重复/);
  assert.equal(saves, 1);
  // Existing v2 exports did not include extraction metadata. Re-exporting an
  // unchanged request after upgrading must retain its saved-note receipt.
  const oldV2 = disk.get('/data/si-codex-reading/1-ABCDEFGH.source.json');
  const oldRequestHash = ctx.TaskCheckpointCache.hashText(JSON.stringify([oldV2.text, oldV2.pages, 'paper_summary', 'Analyze']));
  assert.equal(oldV2.requestHash, oldRequestHash);
  delete oldV2.skippedPages; delete oldV2.extractionWarning;
  await app.codexReading(1, 'copy', 'Analyze');
  const reexported = disk.get('/data/si-codex-reading/1-ABCDEFGH.source.json');
  assert.equal(reexported.importedHash, oldV2.importedHash);
  assert.equal(reexported.importedNoteID, oldV2.importedNoteID);
  assert.match(await app.codexReading(1, 'import'), /无需重复/);
  assert.equal(saves, 1, 'upgrading and re-exporting must not duplicate imported notes');
  const tablePrompt = await app.codexReading(1, 'copy', '保留样本量', 'table_summary');
  assert.match(tablePrompt, /关键结果表/);
  assert.match(tablePrompt, /保留样本量/);
  assert.match(tablePrompt, /table_summary.result.json/);
  const tablePath = '/data/si-codex-reading/1-ABCDEFGH.table_summary.source.json';
  const tableSource = disk.get(tablePath);
  disk.set(tableSource.resultPath, { ...tableSource.resultFormat, markdown: '| 指标 | 数值 |\n| --- | --- |\n| n | 10 |' });
  assert.match(await app.codexReading(1, 'import', '', 'table_summary'), /表格总结已保存/);
  await app.codexReading(1, 'copy', '新的要求', 'table_summary');
  await assert.rejects(app.codexReading(1, 'import', '', 'table_summary'), /不匹配/);
  await assert.rejects(app.codexReading(1, 'copy', '', 'auto_highlight'), /暂|目前支持/);
  // Use the actual parser, annotation validator, renderer, and bundled assets.
  const readPDF = ctx.AutoHighlight.readPDF;
  for (const file of ['llm_client.js', 'auto_highlight.js', 'vendor/katex.min.js', 'markdown_renderer.js', 'paper_content.js', 'paper_annotation.js']) {
    vm.runInContext(fs.readFileSync(`plugin_src/chrome/content/scripts/${file}`, 'utf8'), ctx);
  }
  ctx.AutoHighlight.readPDF = readPDF;
  const cleanPDF = ctx.SIPaperAnnotation.cleanPDF;
  ctx.SIPaperAnnotation.cleanPDF = () => ({ text: 'Results\n\nWe measured temperature at 118 stations and found significant warming across the western mountains.',
    ranges: [{ start: 0, end: 150, page: 1, label: '153' }] });
  const directClean = ctx.SIPaperAnnotation.cleanPDF;
  parent.getCreators = () => [{ creatorType: 'author', firstName: 'Avery', lastName: 'River' }];
  const frontText = [
    'Sample paper', 'Avery River1, Morgan Hill2',
    '1Department of Earth Sciences, University of Minnesota, Minneapolis, USA',
    '2Department of Geology, University of Minnesota, Minneapolis, USA',
    'zInvited contribution by Avery River, recipient of a student presentation award.',
    'Correspondence: Avery River (example@example.org)',
    'Received: 3 November 2021 – Revised: 22 September 2022',
    'Abstract. We measured temperature at 118 stations and quantified the effects.',
    'Results', 'We report observations from several field sites.'
  ].join('\n\n');
  ctx.SIPaperAnnotation.cleanPDF = () => ({ text: frontText, ranges: [{start:0,end:frontText.length,page:1,label:'3309'}] });
  const compactPacket = await app.prepareCodexSource(1,'逐段阅读','paper_annotation');
  assert.equal(compactPacket.credits.lead,'Avery River');
  assert.equal(compactPacket.credits.corresponding,'Avery River');
  assert.deepEqual(Array.from(compactPacket.credits.institutions),['University of Minnesota']);
  assert.doesNotMatch(compactPacket.passages.map(p=>p.text).join(' '), /Correspondence|Received|presentation award|Department of/);
  assert.match(compactPacket.passages[0].text,/118 stations/);
  assert.equal(compactPacket.passages[0].sources[0].label,'3309');
  assert.equal(compactPacket.text.indexOf('We measured'),frontText.indexOf('We measured'));
  delete parent.getCreators;
  ctx.SIPaperAnnotation.cleanPDF = directClean;
  const htmlPrompt = await app.codexReading(1, 'copy', '逐段翻译', 'paper_annotation');
  assert.match(htmlPrompt, /不是普通阅读笔记/);
  const htmlSource = disk.get('/data/si-codex-reading/1-ABCDEFGH.paper_annotation.source.json');
  const htmlResultFor = packet => ({ ...packet.resultFormat, paragraphs: packet.passages.map(part => ({ id: part.id,
    translation: '对 118 个站点的观测发现显著增温。', function: '报告结果', role: '支持论点', observation: '应区分相关与因果。',
    highlights: [{ quote: '118 stations', category: 'evidence' }] })),
    overview: Object.fromEntries(Object.keys(ctx.SIPaperAnnotation.overviewFields).map(key => [key, '依据原文进行论证分析。'])) });
  const compactHTML = await ctx.SICodexReading.codexHTML(compactPacket,htmlResultFor(compactPacket),pdf);
  assert.match(compactHTML, /class="paper-byline"><span><b>第一／通讯作者<\/b> Avery River<\/span><span><b>机构<\/b> University of Minnesota/);
  assert.doesNotMatch(compactHTML,/example@example.org|Received: 3 November|zInvited/);
  const htmlResult = htmlResultFor(htmlSource);
  disk.set(htmlSource.resultPath, { ...htmlResult, paragraphs: [] });
  await assert.rejects(app.codexReading(1, 'import', '', 'paper_annotation'), /缺少完整/);
  disk.set(htmlSource.resultPath, { ...htmlResult, paragraphs: htmlResult.paragraphs.map(p => ({ ...p, id: 999 })) });
  await assert.rejects(app.codexReading(1, 'import', '', 'paper_annotation'), /编号/);
  disk.set(htmlSource.resultPath, htmlResult);
  filesEditable = false;
  await assert.rejects(app.codexReading(1, 'import', '', 'paper_annotation'), /不允许保存 HTML/);
  filesEditable = true;
  assert.match(await app.codexReading(1, 'import', '', 'paper_annotation'), /HTML 附件/);
  const html = disk.get('/saved.html');
  assert.match(html, /class="row"/);
  assert.match(html, /对 118 个站点/);
  assert.match(html, /论证结构总览/);
  assert.match(html, /zotero:\/\/open-pdf\/library\/items\/ABCDEFGH\?page=1/);
  await app.codexReading(1, 'copy', '逐段翻译', 'paper_annotation');
  assert.match(await app.codexReading(1, 'import', '', 'paper_annotation'), /无需重复/);
  assert.equal(htmlSaves, 1);
  disk.delete('/saved.html');
  await app.codexReading(1, 'import', '', 'paper_annotation');
  assert.equal(htmlSaves, 2, 'missing attachment rebuilt');
  items.get(102).getFilePathAsync = async () => false;
  await app.codexReading(1, 'import', '', 'paper_annotation');
  assert.equal(htmlSaves, 3, 'unavailable attachment path rebuilt without passing false to IOUtils');
  fs.writeFileSync('scratch/codex-reading-html.html', html);
  // Use the real attachment resolver: a standalone PDF resolves to itself as parentItem.
  await app.codexReading(standalone.id, 'copy', '逐段翻译', 'paper_annotation');
  const standaloneSource = disk.get('/data/si-codex-reading/1-STANDPDF.paper_annotation.source.json');
  disk.set(standaloneSource.resultPath, htmlResultFor(standaloneSource));
  failReceipt = true;
  assert.match(await app.codexReading(standalone.id, 'import', '', 'paper_annotation'), /回执未能写入/);
  failReceipt = false;
  assert.equal(htmlParents.at(-1), null, 'standalone HTML has no PDF attachment as parent');
  assert.equal(htmlParents[0], parent, 'normal PDFs retain their bibliographic parent');
  assert.match(await app.codexReading(standalone.id, 'import', '', 'paper_annotation'), /无需重复/);
  assert.equal(htmlSaves, 4, 'standalone HTML import is also idempotent');
  // Preserve physical page numbers around empty/ignorable pages with the real cleaner.
  ctx.SIPaperAnnotation.cleanPDF = cleanPDF;
  ctx.AutoHighlight.readPDF = async () => [
    { chars: [], label: 'i' },
    { chars: [{ c: 'We measured temperature at 118 stations and found significant warming across the western mountains.' }], label: '153' },
    { chars: [{ c: ' ', ignorable: true }], label: '154' },
    { chars: [{ c: 'The observed changes support the conclusion with several limitations that require further investigation.' }], label: '155' }
  ];
  const partialMessage = await app.codexReading(1, 'export');
  assert.match(partialMessage, /第 1、3 页无可提取文字，已跳过/);
  const partialPrompt = await app.codexReading(1, 'copy', '逐段翻译', 'paper_annotation');
  assert.match(partialPrompt, /第 1、3 页无可提取文字，已跳过/);
  assert.match(partialPrompt, /这些页未纳入分析/);
  const partialSource = disk.get('/data/si-codex-reading/1-ABCDEFGH.paper_annotation.source.json');
  assert.deepEqual(partialSource.skippedPages, [{ page: 1, label: 'i' }, { page: 3, label: '154' }]);
  assert.deepEqual(partialSource.pages.map(page => page.page), [2, 4]);
  disk.set(partialSource.resultPath, htmlResultFor(partialSource));
  await app.codexReading(1, 'import', '', 'paper_annotation');
  assert.match(disk.get('/saved.html'), /ABCDEFGH\?page=2/);
  assert.match(disk.get('/saved.html'), /ABCDEFGH\?page=4/);
  ctx.AutoHighlight.readPDF = readPDF;
  // Older exported notes remain importable through summary mode.
  const legacy = { ...source, schema: 'si-codex-reading-v1' };
  delete legacy.taskType; delete legacy.requestHash;
  disk.set('/data/si-codex-reading/1-ABCDEFGH.source.json', legacy);
  disk.set(source.resultPath, { schema: 'si-codex-reading-v1', libraryID: 1, attachmentKey: pdf.key, sourceHash: source.sourceHash, markdown: 'Legacy note' });
  assert.match(await app.codexReading(1, 'import'), /已保存/);
  scanned = true;
  await assert.rejects(app.codexReading(1, 'export'), /本地完成 OCR/);
  assert.equal(ctx.SICodexReading.locks.size, 0);
  console.log('Codex reading passed: local export/import, identity validation, permissions, standalone HTML, deduplication, mixed-page export with original page links, scanned PDF rejection, no network.');
})().catch(error => { console.error(error); process.exitCode = 1; });
