// Local file transport for the SI MCP sidecar. The plugin remains the only writer
// of Zotero items; the sidecar exchanges bounded JSON requests in this directory.
var SICodexBridge = {
  version: 1,
  maxBytes: 5 * 1024 * 1024,
  maxTasks: 40,
  intervalMs: 500,
  enabled: false,
  folder: null,
  lastError: null,
  tasks: new Map(),
  _occupiedIDs: new Set(),
  _generation: 0,
  _timer: null,
  _heartbeatTimer: null,
  _pollPromise: null,
  _writes: Promise.resolve(),
  _dispatchChain: Promise.resolve(),
  _preparing: null,
  _stopPromise: null,

  _id(value) {
    if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
      throw new Error("任务或请求 ID 必须是 UUID。");
    }
    return value.toLowerCase();
  },
  _newID() {
    if (typeof Services !== "undefined" && Services.uuid) return this._id(String(Services.uuid.generateUUID()).replace(/[{}]/g, ""));
    if (typeof crypto !== "undefined" && crypto.randomUUID) return this._id(crypto.randomUUID());
    throw new Error("当前环境无法创建任务 UUID。");
  },
  _copy(value) { return JSON.parse(JSON.stringify(value)); },
  _error(error) { return String(error?.message || error || "未知错误").slice(0, 1000); },
  _checkSize(value) {
    const json = JSON.stringify(value);
    let bytes = 0;
    for (const char of json) {
      const code = char.codePointAt(0);
      bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    }
    if (bytes > this.maxBytes) throw new Error("JSON 超过 5 MiB 限制，请缩小任务或结果。");
    return value;
  },
  _path(area, id) { return PathUtils.join(this.folder, area, this._id(id) + ".json"); },
  _current(generation) { return this.enabled && this._generation === generation && !this._controller?.signal.aborted; },
  _requireActive(generation = this._generation) {
    if (!this._current(generation)) throw new Error("Codex 联动已停用，操作已取消。");
  },
  async _readJSON(path) {
    const stat = await IOUtils.stat(path, { followSymlinks: false });
    if (stat.type && stat.type !== "regular") throw new Error("只允许读取普通 JSON 文件。");
    if (stat.size > this.maxBytes) throw new Error("JSON 超过 5 MiB 限制。");
    return this._checkSize(await IOUtils.readJSON(path));
  },
  _writeJSON(path, value, generation = null) {
    const snapshot = this._copy(this._checkSize(value));
    const work = this._writes.catch(() => {}).then(async () => {
      if (generation !== null) this._requireActive(generation);
      await IOUtils.writeJSON(path, snapshot, { tmpPath: path + ".tmp", flush: true });
    });
    this._writes = work;
    return work;
  },
  _saveTask(task, generation = null) { return this._writeJSON(this._path("tasks", task.id), task, generation); },
  _summary(task) {
    return this._copy({ taskID: task.id, status: task.status, itemID: task.itemID, title: task.title || "",
      taskType: task.taskType, createdAt: task.createdAt, updatedAt: task.updatedAt,
      passageCount: task.passages?.length || 0, prompt: task.packet?.prompt ?? task.prompt ?? "",
      resultFormat: task.packet?.resultFormat || null, sourceURI: task.packet?.sourceURI || "", skippedPages: task.packet?.skippedPages || [],
      extractionWarning: task.packet?.extractionWarning || "", error: task.error || null,
      receiptPersistent: task.receiptPersistent !== false, storageWarning: task.storageWarning || null,
      result: task.receipt || task.versions?.at(-1)?.receipt || null, versions: (task.versions || []).map(version => version.receipt) });
  },
  status() {
    return { version: this.version, enabled: this.enabled, folder: this.folder, updatedAt: Date.now(),
      startedAt: this.startedAt || null, lastError: this.lastError, maxTasks: this.maxTasks,
      taskCount: this._occupiedIDs.size, tasks: [...this.tasks.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(task => this._summary(task)) };
  },
  _heartbeat(generation = null) {
    if (!this.folder) return Promise.resolve();
    const { tasks, ...status } = this.status();
    return this._writeJSON(PathUtils.join(this.folder, "status.json"), status, generation);
  },
  async init(app) {
    if (this.enabled || this._stopPromise) await this.stop();
    this.app = app;
    this.folder = PathUtils.join(Zotero.DataDirectory.dir, "si-codex-bridge");
    this.tasks = new Map(); this._occupiedIDs = new Set(); this.lastError = null;
    for (const name of ["", "inbox", "outbox", "tasks"]) {
      await IOUtils.makeDirectory(name ? PathUtils.join(this.folder, name) : this.folder, { ignoreExisting: true });
    }
    for (const path of await IOUtils.getChildren(PathUtils.join(this.folder, "tasks"))) {
      const filename = String(path).split(/[\\/]/).at(-1);
      if (!filename.endsWith(".json")) continue;
      let id;
      try { id = this._id(filename.slice(0, -5)); } catch (_) { continue; }
      this._occupiedIDs.add(id);
      try {
        const task = await this._readJSON(path);
        if (task.version !== 1 || task.id !== id || !["preparing", "ready", "completed", "failed"].includes(task.status)
            || typeof task.createdAt !== "string" || !Number.isFinite(Date.parse(task.createdAt)) || !Array.isArray(task.versions)
            || (["ready", "completed"].includes(task.status) && (!task.packet || !Array.isArray(task.passages)))) throw new Error("任务记录格式无效。");
        if (task.packet && Array.isArray(task.passages)) delete task.packet.passages;
        if (task.status === "preparing") {
          task.status = "failed"; task.error = "Zotero 或插件在正文准备完成前关闭，请重新创建阅读任务。";
          task.updatedAt = new Date().toISOString();
          await this._saveTask(task);
        }
        this.tasks.set(id, task);
      } catch (error) { this.lastError = `任务 ${id} 无法读取：${this._error(error)}；原文件已保留。`; }
    }
    await this._heartbeat();
    return this.status();
  },
  async start() {
    if (this._stopPromise) await this._stopPromise;
    if (!this.app || !this.folder) throw new Error("Codex 联动尚未初始化。");
    if (this.enabled) return this.status();
    const Controller = typeof AbortController !== "undefined" ? AbortController : Zotero.getMainWindow().AbortController;
    this._controller = new Controller(); this.enabled = true; this._generation++;
    this.startedAt = Date.now();
    const generation = this._generation;
    try { await this._heartbeat(generation); }
    catch (error) { this.enabled = false; this._controller.abort(); this.lastError = this._error(error); throw error; }
    this._schedule(generation);
    this._scheduleHeartbeat(generation);
    return this.status();
  },
  _schedule(generation) {
    if (!this._current(generation) || this._timer !== null) return;
    this._timer = setTimeout(async () => {
      this._timer = null;
      try { await this.poll(); } catch (error) { this.lastError = this._error(error); }
      this._schedule(generation);
    }, this.intervalMs);
  },
  _scheduleHeartbeat(generation) {
    if (!this._current(generation) || this._heartbeatTimer !== null) return;
    this._heartbeatTimer = setTimeout(async () => {
      this._heartbeatTimer = null;
      try { await this._heartbeat(generation); }
      catch (error) { if (this._current(generation)) this.lastError = this._error(error); }
      this._scheduleHeartbeat(generation);
    }, 1000);
  },
  stop() {
    this.enabled = false; this._generation++;
    if (this._timer !== null) { clearTimeout(this._timer); this._timer = null; }
    if (this._heartbeatTimer !== null) { clearTimeout(this._heartbeatTimer); this._heartbeatTimer = null; }
    this._controller?.abort();
    if (this._stopPromise) return this._stopPromise;
    const interrupted = this._preparing && this.tasks.get(this._preparing);
    this._preparing = null;
    this._stopPromise = (async () => {
      if (interrupted?.status === "preparing") {
        interrupted.status = "failed"; interrupted.error = "Codex 联动已停用，正文准备已取消。";
        interrupted.updatedAt = new Date().toISOString();
        await this._saveTask(interrupted);
      }
      await this._heartbeat();
    })().catch(error => { this.lastError = this._error(error); }).finally(() => { this._stopPromise = null; });
    return this._stopPromise;
  },
  dispatch(method, args = {}) {
    const generation = this._generation;
    const work = this._dispatchChain.catch(() => {}).then(() => this._dispatch(method, args, generation));
    this._dispatchChain = work;
    return work;
  },
  async _dispatch(method, input, generation) {
    const fields = {
      si_status: [], si_get_selection: [], si_prepare_reading: ["itemID", "taskType", "prompt"],
      si_list_tasks: ["limit"], si_get_task: ["taskID"], si_read_passages: ["taskID", "offset", "limit"],
      si_submit_result: ["taskID", "result"]
    };
    if (!Object.prototype.hasOwnProperty.call(fields, method)) throw new Error("不支持的 Codex 联动方法。");
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("args 必须是 JSON 对象。");
    if (Object.keys(input).some(key => !fields[method].includes(key))) throw new Error("请求包含不支持的参数。");
    const args = this._copy(this._checkSize(input));
    if (method === "si_status") { const { folder, ...status } = this.status(); return status; }
    this._requireActive(generation);
    if (method === "si_get_selection") {
      return { items: ZoteroAdapter.getSelectedItems().map(item => ({ itemID: item.id, libraryID: item.libraryID,
        key: item.key || "", title: item.getField?.("title") || item.attachmentFilename || "", itemType: item.itemType || (item.isAttachment?.() ? "attachment" : "regular") })) };
    }
    if (method === "si_prepare_reading") return this._prepare(args, generation);
    if (method === "si_list_tasks") {
      const limit = args.limit ?? 20;
      if (!Number.isInteger(limit) || limit < 1 || limit > 40) throw new Error("limit 必须是 1–40 的整数。");
      const tasks = this.status().tasks;
      return { tasks: tasks.slice(0, limit), total: this._occupiedIDs.size, maxTasks: this.maxTasks };
    }
    if (!["si_get_task", "si_read_passages", "si_submit_result"].includes(method)) throw new Error("不支持的 Codex 联动方法。");
    const task = this.tasks.get(this._id(args.taskID));
    if (!task) throw new Error("找不到阅读任务。");
    if (method === "si_get_task") return this._summary(task);
    if (!["ready", "completed"].includes(task.status)) throw new Error(task.error || "正文尚未准备完成，请先查询任务状态。");
    if (method === "si_read_passages") {
      const offset = args.offset ?? 0, limit = args.limit ?? 8;
      if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 20) {
        throw new Error("offset 必须为非负整数，limit 必须是 1–20 的整数。");
      }
      const passages = task.passages.slice(offset, offset + limit);
      return this._copy({ taskID: task.id, sourceURI: task.packet.sourceURI || "", passages, total: task.passages.length,
        nextOffset: offset + passages.length < task.passages.length ? offset + passages.length : null });
    }
    if (!args.result || typeof args.result !== "object" || Array.isArray(args.result)) throw new Error("result 必须是结果 JSON 对象。");
    const requestResultHash = TaskCheckpointCache.hashText(JSON.stringify(args.result));
    const previous = task.versions.find(version => version.requestResultHash === requestResultHash);
    // Reserve enough space for the bounded receipt before allowing a Zotero
    // write. Never delete an older version to fit a newly submitted result.
    const projected = this._copy(task);
    const reservedReceipt = "x".repeat(8192);
    projected.receipt = reservedReceipt; projected.error = null; projected.status = "completed";
    projected.receiptPersistent = false; projected.storageWarning = "x".repeat(4096);
    projected.updatedAt = new Date().toISOString();
    const projectedVersion = projected.versions.find(version => version.requestResultHash === requestResultHash);
    if (projectedVersion) projectedVersion.receipt = reservedReceipt;
    else projected.versions.push({ requestResultHash, receipt: reservedReceipt });
    this._checkSize(projected);
    let receipt;
    try {
      this._requireActive(generation);
      receipt = await this.app.importCodexPacket(task.packet, args.result, previous?.receipt, { signal: this._controller.signal });
    } catch (error) {
      task.error = this._error(error); task.updatedAt = new Date().toISOString();
      try { await this._saveTask(task); } catch (saveError) { this.lastError = this._error(saveError); }
      throw error;
    }
    // A Zotero save can already have committed when stop is requested. Persist
    // its receipt even then; no additional Zotero writes happen in this bridge.
    const savedReceipt = { itemID: receipt.itemID, kind: String(receipt.kind || "").slice(0, 80),
      title: String(receipt.title || "").slice(0, 1000), duplicate: receipt.duplicate === true,
      resultHash: String(receipt.resultHash || "").slice(0, 128) };
    const version = { requestResultHash, receipt: savedReceipt };
    if (previous) Object.assign(previous, version); else task.versions.push(version);
    task.receipt = savedReceipt; task.status = "completed"; task.error = null; task.updatedAt = new Date().toISOString();
    task.receiptPersistent = true; task.storageWarning = null;
    try { await this._saveTask(task); }
    catch (error) {
      // Keep the in-memory receipt so a retry in this session stays idempotent.
      // Explicitly report the committed item rather than misreporting a failed
      // Zotero save; a disk failure cannot guarantee recovery after a restart.
      task.receiptPersistent = false;
      task.storageWarning = `结果已保存到 Zotero（itemID=${savedReceipt.itemID}），但任务回执无法写入磁盘：${this._error(error)}。请保留此条目编号；重启后重新提交可能重复创建结果。`;
      this.lastError = task.storageWarning;
    }
    return this._summary(task);
  },
  async _prepare(args, generation) {
    if (this._preparing) throw new Error("已有正文准备任务，请等待完成后再创建。");
    if (this._occupiedIDs.size >= this.maxTasks) throw new Error("已达到 40 个阅读任务上限；请先备份并整理联动目录中的旧任务。插件不会自动删除结果。");
    if (!["paper_summary", "table_summary", "paper_annotation"].includes(args.taskType)) throw new Error("请选择有效的阅读任务类型。");
    const selection = ZoteroAdapter.getSelectedItems();
    let itemID = args.itemID;
    if (itemID === undefined) {
      if (selection.length !== 1) throw new Error("请在 Zotero 中只选中一篇文献，或指定当前选择中的 itemID。");
      itemID = selection[0].id;
    }
    if (!Number.isInteger(itemID) || !selection.some(item => item.id === itemID)) throw new Error("只能读取当前在 Zotero 中选中的文献。");
    if (args.prompt !== undefined && typeof args.prompt !== "string") throw new Error("prompt 必须是字符串。");
    const prompt = args.prompt ?? this.app.getSummaryPrompt(args.taskType);
    const item = selection.find(item => item.id === itemID);
    const now = new Date().toISOString();
    const task = { version: 1, id: this._newID(), itemID, title: item.getField?.("title") || item.attachmentFilename || "",
      taskType: args.taskType, prompt, status: "preparing", createdAt: now, updatedAt: now, versions: [], error: null };
    this.tasks.set(task.id, task); this._occupiedIDs.add(task.id); this._preparing = task.id;
    try { await this._saveTask(task, generation); }
    catch (error) { this.tasks.delete(task.id); this._occupiedIDs.delete(task.id); this._preparing = null; throw error; }
    const summary = this._summary(task);
    const signal = this._controller.signal;
    this._preparePromise = Promise.resolve().then(async () => {
      try {
        this._requireActive(generation);
        const packet = await this.app.prepareCodexSource(itemID, prompt, args.taskType, { signal });
        this._requireActive(generation);
        const { passages: preparedPassages, ...source } = packet;
        const passages = preparedPassages ?? this.app.codexPassages(source).passages;
        if (!passages.length) throw new Error("没有可供读取的正文段落。");
        const ready = { ...task, packet: source, passages, status: "ready", updatedAt: new Date().toISOString() };
        await this._saveTask(ready, generation);
        this._requireActive(generation);
        Object.assign(task, ready);
      } catch (error) {
        if (!this._current(generation)) return;
        task.status = "failed"; task.error = this._error(error); task.updatedAt = new Date().toISOString();
        this.lastError = task.error;
        try { await this._saveTask(task, generation); } catch (saveError) { this.lastError = this._error(saveError); }
      } finally { if (this._preparing === task.id) this._preparing = null; }
    });
    return summary;
  },
  poll() {
    if (!this.enabled) return Promise.resolve();
    if (this._pollPromise) return this._pollPromise;
    const generation = this._generation;
    this._pollPromise = this._poll(generation).finally(() => { this._pollPromise = null; });
    return this._pollPromise;
  },
  async _poll(generation) {
    try {
      for (const path of await IOUtils.getChildren(PathUtils.join(this.folder, "inbox"))) {
        if (!this._current(generation)) return;
        const filename = String(path).split(/[\\/]/).at(-1);
        if (!filename.endsWith(".json")) continue;
        let id;
        try { id = this._id(filename.slice(0, -5)); } catch (_) { continue; }
        let response;
        try {
          const request = await this._readJSON(path);
          const now = Date.now(), createdAt = typeof request.createdAt === "number" ? request.createdAt : Date.parse(request.createdAt),
            deadlineAt = typeof request.deadlineAt === "number" ? request.deadlineAt : Date.parse(request.deadlineAt);
          if (request.version !== 1 || request.id !== id || typeof request.method !== "string") throw new Error("请求格式或 ID 无效。");
          if (!Number.isFinite(createdAt) || !Number.isFinite(deadlineAt) || createdAt < this.startedAt
              || createdAt > now + 5000 || deadlineAt <= now || deadlineAt < createdAt) throw new Error("请求已过期或创建于本次联动启动之前，请重新请求。");
          // A retained response is the receipt for a transport retry. Never run
          // the same UUID twice after a successful response was persisted.
          const responsePath = this._path("outbox", id);
          if (await IOUtils.exists(responsePath)) {
            const previous = await this._readJSON(responsePath);
            if (previous.version === 1 && previous.id === id && typeof previous.ok === "boolean") {
              await IOUtils.remove(path, { ignoreAbsent: true }); continue;
            }
          }
          this._requireActive(generation);
          response = this._checkSize({ version: 1, id, ok: true, result: await this.dispatch(request.method, request.args) });
        } catch (error) { response = { version: 1, id, ok: false, error: this._error(error) }; }
        if (!this._current(generation)) return;
        await this._writeJSON(this._path("outbox", id), response, generation);
        await IOUtils.remove(path, { ignoreAbsent: true });
      }
    } catch (error) { if (this._current(generation)) this.lastError = this._error(error); }
  }
};
