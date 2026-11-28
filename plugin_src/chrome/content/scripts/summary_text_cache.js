// input: PDF attachment info, configuration parameters, extract worker function
// output: Extracted clean text string with caching metadata
// pos: In-memory session cache for PDF extracted text preventing duplicate extraction across tasks

// Bounded session cache for summary/table PDF extraction, separate from library chat.
var SummaryTextCache = {
  entries: new Map(), pending: new Map(), maxChars: 6000000, maxEntries: 8,
  fingerprint(info, config) {
    try {
      if (!info.filePath) return null;
      const file = Zotero.File.pathToFile(info.filePath);
      if (!file.exists()) return null;
      return JSON.stringify([info.attachmentItem.libraryID, info.attachmentItem.key || info.attachmentItem.id,
        file.path, file.lastModifiedTime, file.fileSize, config.mineruMode, config.mineruModel]);
    } catch (_) { return null; }
  },
  clear() { this.entries.clear(); this.pending.clear(); },
  async readPDF(info, config, report, { signal } = {}) {
    return this.get(info, config, async () => {
      report("正在读取 PDF 正文…");
      let result;
      try { result = await Zotero.PDFWorker.getFullText(info.attachmentItem.id, null); }
      catch (error) { if (signal?.aborted) throw this.abortError(); }
      if (signal?.aborted) throw this.abortError();
      const text = result?.text || "";
      if (text.trim()) {
        // Zotero uses form feeds between physical pages and trims the joined
        // string. Empty leading/trailing pages can therefore lose their offsets.
        const pages = text.split("\f");
        const readable = pages.filter(page => page.trim()).length;
        const total = result.totalPages;
        let warning = "";
        if (!Number.isInteger(total) || total < pages.length) {
          warning = "无法核对 PDF 总页数，本次仅依据可提取的文字。";
        } else if (readable < total) {
          const missing = pages.flatMap((page, index) => page.trim() ? [] : [index + 1]);
          const location = pages.length === total ? "第 " + missing.join("、") + " 页" : "共 " + (total - readable) + " 页";
          warning = "PDF " + location + "未提取到文字，本次分析仅覆盖其余页面。";
        }
        return { text, method: "text-layer", warning };
      }
      if (!info.filePath) throw new Error("此 PDF 没有可读取的本地文件。");
      report("未找到可复制文字，正在使用 MinerU 解析扫描版 PDF…");
      const bytes = await ZoteroAdapter.readFileBinary(info.filePath);
      if (signal?.aborted) throw this.abortError();
      const parsed = await MinerUClient.parsePdf(info.fileName, bytes,
        { mode: config.mineruMode, token: config.mineruToken, model: config.mineruModel, signal }, report);
      return { text: parsed.markdown || "", method: "mineru", warning: "" };
    }, report, { signal });
  },
  abortError() { const error = new Error('任务已暂停；已完成的分段保留。'); error.name = 'AbortError'; return error; },
  wait(work, signal, timeoutMs = 0) {
    work = Promise.resolve(work);
    if (signal?.aborted) return Promise.reject(this.abortError());
    return new Promise((resolve, reject) => {
      let timer;
      const cleanup = () => { if (timer) clearTimeout(timer); signal?.removeEventListener('abort', abort); };
      const abort = () => { cleanup(); reject(this.abortError()); };
      signal?.addEventListener('abort', abort, { once: true });
      if (timeoutMs) timer = setTimeout(() => { cleanup(); reject(new Error('等待已有提取任务超时，请稍后继续。')); }, timeoutMs);
      work.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    });
  },
  async get(info, config, extract, report = () => {}, { signal } = {}) {
    if (signal?.aborted) throw this.abortError();
    const key = this.fingerprint(info, config);
    if (key && this.entries.has(key)) {
      const result = this.entries.get(key); this.entries.delete(key); this.entries.set(key, result);
      report('已复用本次会话中提取的 PDF 正文。'); return { ...result, cached: true };
    }
    if (key && this.pending.has(key)) {
      report('正在等待同一 PDF 的正文提取完成…');
      const result = await this.wait(this.pending.get(key), signal, 60000);
      return { ...result, cached: true };
    }
    const work = (async () => {
      const extracted = await extract();
      const result = typeof extracted === "string" ? { text: extracted } : extracted;
      const text = result?.text;
      if (signal?.aborted) throw this.abortError();
      if (!String(text || '').trim()) throw new Error('PDF 中未提取到可用于总结的文字。');
      if (key && this.fingerprint(info, config) === key && text.length <= this.maxChars) {
        this.entries.set(key, result);
        let size = [...this.entries.values()].reduce((n, value) => n + value.text.length, 0);
        while (this.entries.size > this.maxEntries || size > this.maxChars) {
          const oldest = this.entries.keys().next().value; size -= this.entries.get(oldest).text.length; this.entries.delete(oldest);
        }
      }
      return result;
    })();
    if (key) this.pending.set(key, work);
    const done = () => { if (key && this.pending.get(key) === work) this.pending.delete(key); };
    work.then(done, done);
    return { ...await this.wait(work, signal), cached: false };
  }
};
