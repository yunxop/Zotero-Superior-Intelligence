// input: User selection of Zotero literature items, prompt options, LLM profile configuration
// output: Rendered markdown summary, auto-highlight preview, batch queue status, Zotero note persistence
// pos: UI controller and interaction layer for Zotero Superior Intelligence dashboard

(function () {
  "use strict";

  window.addEventListener("load", () => {
    const app = Zotero.MinerUAI;
    const workspace = document.getElementById("mineru-dashboard-content");
    const tabs = ["analysis", "tasks", "tools", "settings"].map(key => ({
      key, button: document.getElementById(`si-tab-${key}`), panel: document.getElementById(`si-panel-${key}`)
    }));
    const activateTab = key => {
      for (const tab of tabs) {
        const active = tab.key === key;
        tab.button.setAttribute("aria-selected", String(active));
        tab.button.tabIndex = active ? 0 : -1;
        tab.panel.hidden = !active;
      }
      workspace.scrollTop = 0;
    };
    for (const [index, tab] of tabs.entries()) {
      tab.button.addEventListener("click", () => activateTab(tab.key));
      tab.button.addEventListener("keydown", event => {
        const targets = {
          ArrowLeft: (index + tabs.length - 1) % tabs.length,
          ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1
        };
        if (!Object.hasOwn(targets, event.key)) return;
        event.preventDefault();
        const next = tabs[targets[event.key]];
        activateTab(next.key);
        next.button.focus();
      });
    }
    document.getElementById("si-library-chat")?.addEventListener("click", () => app.openLibraryChat());
    document.getElementById("si-writing-knowledge")?.addEventListener("click", () => app.openWritingKnowledge());
    const args = window.arguments?.[0];
    window.siSelectedItemID = args?.wrappedJSObject?.selectedItemID || args?.selectedItemID || null;
    const status = document.getElementById("mineru-dashboard-status");
    const itemLabel = document.getElementById("mineru-selected-item");
    const resultView = document.getElementById("mineru-dashboard-result");
    const summaryButton = document.getElementById("si-summary");
    const typeField = document.getElementById("si-summary-type");
    const promptField = document.getElementById("si-summary-prompt");
    const presetField = document.getElementById("si-prompt-preset");
    const promptPresets = app.getSummaryPromptPresets();
    let currentPreset = app.getSummaryPromptPreset(), editorType = null, editorPreset = null;
    const promptDrafts = new Map();
    const promptKey = (type, preset) => type === "paper_summary" ? `${type}:${preset}` : type;
    const rememberDraft = () => {
      if (editorType && editorType !== "auto_highlight") promptDrafts.set(promptKey(editorType, editorPreset), promptField.value);
    };
    const profileField = document.getElementById("si-dashboard-profile");
    const thinkingButton = document.getElementById("si-thinking"), outputField = document.getElementById("si-output-limit");
    const defaultLimit = 16384;
    const limits = {};
    typeField.value = app.getLastSummaryType?.() || typeField.value || "paper_summary";
    let thinking = app.getTaskSettings?.(typeField.value)?.thinking === true;
    const paintThinking = () => { thinkingButton.textContent = thinking ? "思考：开启" : "思考：关闭"; thinkingButton.setAttribute("aria-pressed", String(thinking)); };
    paintThinking();
    thinkingButton.addEventListener("click", () => { thinking = !thinking; app.saveTaskSettings?.(typeField.value, { thinking }); paintThinking(); });
    outputField.addEventListener("change", () => { limits[typeField.value] = Number(outputField.value); app.saveTaskSettings?.(typeField.value, { maxTokens: limits[typeField.value] }); });
    const taskConfig = () => ({ ...app.getConfig(), llmThinking: thinking, llmMaxTokens: limits[typeField.value] || defaultLimit });
    let busy = false;
    let selection = [], currentJobID = null;
    const selectionRows = new Map();
    const extractButton = document.getElementById("mineru-dashboard-extract");
    const itemTitle = item => (item?.isAttachment?.() ? item.attachmentFilename : "") || item?.getField?.("title");
    const pickedIDs = () => selection.filter(row => row.checked).map(row => row.id);
    const updateSelectionCount = () => {
      const ids = pickedIDs(), count = ids.length;
      const annotation = typeField.value === "paper_annotation";
      document.getElementById("si-selection-count").textContent = `已勾选 ${count} / ${selection.length} 篇`;
      if (annotation) summaryButton.textContent = "生成双栏批注 HTML";
      else if (count > 1) summaryButton.textContent = `批量${typeField.value === "auto_highlight" ? "高亮" : typeField.value === "table_summary" ? "生成表格总结" : "总结"}（${count} 篇）`;
      else summaryButton.textContent = typeField.value === "auto_highlight" ? "为所选文献添加高亮" : "生成并保存到文献笔记";
      summaryButton.disabled = busy || count === 0 || (annotation && count > 1);
      extractButton.disabled = busy || count === 0;
      document.getElementById("si-extract-selection").textContent = count
        ? `提取目标：${itemTitle(Zotero.Items.get(ids[0])) || `文献 ${ids[0]}`}${count > 1 ? "（所勾选的第一篇）" : ""}`
        : "请先在「文献分析」勾选一篇文献或 PDF。";
    };
    const html = (tag) => document.createElementNS("http://www.w3.org/1999/xhtml", tag);
    for (const preset of promptPresets) {
      const option = html("option"); option.value = preset.id; option.textContent = preset.label; presetField.append(option);
    }
    presetField.value = currentPreset;
    const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
    const taskViews = new Map();
    const renderTasks = () => {
      if (window.closed) return;
      const data = app.getSummaryTasks();
      const running = data.items.filter((task) => task.status === "running");
      setText(document.getElementById("si-task-total"), String(data.totals.created));
      setText(document.getElementById("si-task-running"), String(running.length));
      setText(document.getElementById("si-task-completed"), String(data.totals.completed));
      setText(document.getElementById("si-task-failed"), String(data.totals.failed + data.totals.interrupted));
      for (const [containerID, tasks, emptyText] of [
        ["si-task-active-list", running, "当前没有进行中的文献任务。"],
        ["si-task-history-list", data.items.filter((task) => task.status !== "running"), "尚无历史任务。"]
      ]) {
        const container = document.getElementById(containerID);
        let view = taskViews.get(containerID);
        if (!view) { view = { rows: new Map(), order: null }; taskViews.set(containerID, view); }
        if (!tasks.length) {
          if (view.order !== "empty") {
            const label = html("span"); label.className = "si-task-empty"; label.textContent = emptyText;
            container.replaceChildren(); container.append(label); view.order = "empty"; view.rows.clear();
          }
          continue;
        }
        const keys = tasks.map((task, index) => task.id || `${task.createdAt}:${task.itemID}:${index}`);
        const keep = new Set(keys);
        for (const key of view.rows.keys()) if (!keep.has(key)) view.rows.delete(key);
        for (const [index, task] of tasks.entries()) {
          const key = keys[index];
          let entry = view.rows.get(key);
          if (!entry) {
            const row = html("div"), title = html("button"), detail = html("small");
            row.className = "si-task-row"; title.type = "button"; title.className = "si-task-link";
            title.title = "在文献库中定位此文献";
            entry = { row, title, detail, task, resume: null }; view.rows.set(key, entry);
            title.addEventListener("click", async () => {
              try { await app.locateSummaryTask(entry.task); }
              catch (error) { status.textContent = error.message; }
            });
            row.append(title, detail);
          }
          entry.task = task;
          const { row, title, detail } = entry;
          if (row.dataset.status !== task.status) row.dataset.status = task.status;
          if (title.textContent !== task.title) title.textContent = task.title;
          const state = { running: "进行中", completed: task.promptType === "paper_annotation" ? "已保存 HTML 附件" : task.promptType === "auto_highlight" ? "高亮处理完成" : "已完成并保存笔记", failed: "失败", interrupted: task.noteID ? "未完成 · 部分已保存" : "中断" }[task.status] || task.status;
          const ms = task.durationMs ?? (task.status === "interrupted" ? null : task.finishedAt ? Date.parse(task.finishedAt) - Date.parse(task.createdAt) : Date.now() - Date.parse(task.createdAt));
          const seconds = Math.max(0, Math.round(ms / 1000));
          const elapsed = ms === null || !Number.isFinite(ms) ? "耗时未记录" : `总耗时 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
          entry.dateLabel ||= new Date(task.createdAt).toLocaleString("zh-CN");
          const description = `${state} · ${task.promptType === "paper_annotation" ? "双栏批注 HTML" : task.promptType === "auto_highlight" ? "文献高亮标记" : task.promptType === "table_summary" ? "表格总结" : "文献总结"} · ${elapsed} · 配置 ${task.profileSlot} · ${entry.dateLabel} · ${task.stage || ""}`;
          if (detail.textContent !== description) detail.textContent = description;
          const resumable = ["interrupted", "failed"].includes(task.status) && task.itemID && ["paper_summary", "table_summary", "auto_highlight", "paper_annotation"].includes(task.promptType);
          if (resumable && !entry.resume) {
            const resume = html("button"); resume.type = "button"; resume.textContent = "继续任务";
            resume.addEventListener("click", async () => {
              if (busy) return;
              const task = entry.task;
              rememberDraft();
              typeField.value = task.promptType;
              if (task.promptType === "paper_summary") currentPreset = task.promptPreset || "general";
              app.saveLastSummaryType?.(task.promptType);
              if (task.profileSlot) app.setActiveProfile(task.profileSlot);
              if (task.settings) app.saveTaskSettings?.(task.promptType, task.settings);
              loadPrompt();
              if (task.prompt && task.promptType !== "auto_highlight") promptField.value = task.prompt;
              window.siLoadSelection([task.itemID]);
              activateTab("analysis");
              await summarize();
            });
            row.append(resume); entry.resume = resume;
          }
          if (entry.resume) { entry.resume.disabled = busy; entry.resume.hidden = !resumable; }
          const hasHTML = task.promptType === "paper_annotation" && task.status === "completed" && task.attachmentID;
          if (hasHTML && !entry.openHTML) {
            const button = html("button"); button.type = "button"; button.textContent = "打开 HTML";
            button.addEventListener("click", async () => {
              try { await app.openPaperAnnotation(entry.task.attachmentID); }
              catch (error) { status.textContent = error.message; }
            });
            row.append(button); entry.openHTML = button;
          }
          if (entry.openHTML) entry.openHTML.hidden = !hasHTML;
        }
        const order = JSON.stringify(keys);
        if (view.order !== order) {
          container.replaceChildren(); container.append(...keys.map(key => view.rows.get(key).row));
          view.order = order;
        }
      }
    };
    renderTasks();

    const loadPrompt = () => {
      const saved = app.getTaskSettings?.(typeField.value);
      if (saved) { thinking = saved.thinking; limits[typeField.value] = saved.maxTokens; paintThinking(); }
      outputField.value = String(limits[typeField.value] || defaultLimit);
      const typeLabel = typeField.selectedOptions?.[0]?.textContent;
      if (typeLabel) document.getElementById("si-output-label").textContent = `${typeLabel}输出上限`;
      const highlight = typeField.value === "auto_highlight";
      const annotation = typeField.value === "paper_annotation";
      const paper = typeField.value === "paper_summary";
      const copyButton = document.getElementById("si-codex-copy");
      if (copyButton) {
        copyButton.textContent = `复制${annotation ? " HTML" : paper ? "总结" : highlight ? "" : "表格"}提示词`;
        for (const action of ["export", "copy", "import"]) document.getElementById(`si-codex-${action}`).disabled = highlight;
        const preview = document.getElementById("si-codex-prompt");
        preview.value = ""; preview.hidden = true;
        document.getElementById("si-codex-status").textContent = highlight ? "此入口暂不支持 PDF 原文高亮，请选择总结、表格或 HTML。" : "";
      }
      presetField.value = currentPreset;
      document.getElementById("si-prompt-preset-box").hidden = !paper;
      const preset = promptPresets.find(preset => preset.id === currentPreset);
      document.getElementById("si-prompt-preset-description").textContent = preset?.description || "";
      promptField.value = highlight ? app.getHighlightRules() : promptDrafts.get(promptKey(typeField.value, currentPreset)) ?? app.getSummaryPrompt(typeField.value, currentPreset);
      editorType = typeField.value; editorPreset = currentPreset;
      promptField.readOnly = highlight;
      document.getElementById("si-prompt-save").hidden = highlight;
      document.getElementById("si-prompt-reset").hidden = highlight;
      document.getElementById("si-highlight-legend").hidden = !highlight;
      document.getElementById("si-action-help").textContent = annotation
        ? "每次勾选一篇论文。可修改翻译和论证批注的侧重点，结果保存为单个 HTML 附件。无文字层的 PDF 使用当前 MinerU 配置提取。"
        : highlight
        ? "将按以上规则标记所选文献的 PDF 原句，目标约 5%–15%，宁少勿滥；重复内容会跳过。需要可定位文字层，长文将分组分析并使用当前模型的 Token。"
        : "提示词可编辑，点击“保存提示词”后下次打开仍保留；各总结角度独立保存。生成结果自动保存为文献子笔记。";
      resultView.dataset.mode = annotation ? "annotation" : highlight ? "highlight" : "summary";
      updateSelectionCount();
    };
    loadPrompt();
    typeField.addEventListener("change", () => { rememberDraft(); app.saveLastSummaryType?.(typeField.value); loadPrompt(); });
    presetField.addEventListener("change", () => {
      if (busy) return;
      rememberDraft();
      currentPreset = app.setSummaryPromptPreset(presetField.value);
      loadPrompt();
    });
    document.getElementById("si-prompt-save").addEventListener("click", () => {
      try {
        app.saveSummaryPrompt(typeField.value, promptField.value, currentPreset);
        promptDrafts.delete(promptKey(typeField.value, currentPreset));
        status.textContent = "提示词已保存。";
      } catch (error) { status.textContent = error.message; }
    });
    document.getElementById("si-prompt-reset").addEventListener("click", () => {
      promptField.value = app.resetSummaryPrompt(typeField.value, currentPreset);
      promptDrafts.delete(promptKey(typeField.value, currentPreset));
      status.textContent = "已恢复并保存预设提示词。";
    });

    const refresh = () => {
      const firstID = pickedIDs()[0];
      const item = firstID ? Zotero.Items.get(firstID) : null;
      itemLabel.textContent = pickedIDs().length > 1 ? `本次处理 ${pickedIDs().length} 个文献 / PDF` : itemTitle(item) ||
        "未选择文献。请在 Zotero 文献列表中选择条目。";
      const config = app.getConfig();
      profileField.replaceChildren();
      app.getProfiles().forEach((profile, index) => {
        const option = html("option"); option.value = String(index + 1);
        option.textContent = `${profile.name || `配置 ${index + 1}`} · ${profile.model || "未填写模型"}`;
        profileField.append(option);
      });
      profileField.value = String(config.llmSlot);
      document.getElementById("mineru-current-config").textContent =
        `MinerU：${config.mineruMode === "precise" ? `精准模式（${config.mineruModel}）` : "Agent 模式"}；` +
        `模型配置 ${config.llmSlot}：${config.llmModel || "未填写"}；API Key：${config.llmApiKey ? "已填写" : "未填写"}`;
      return item;
    };
    window.siLoadSelection = ids => {
      if (busy) { status.textContent = "队列正在运行，结束后可重新读取文献库选择。"; return; }
      selection = [...new Set(Array.from(ids || []))].filter(Number.isInteger).map(id => ({ id, checked: true }));
      const list = document.getElementById("si-selection-list"); list.replaceChildren(); selectionRows.clear();
      for (const entry of selection) {
        const item = Zotero.Items.get(entry.id);
        const row = html("div"); row.className = "si-selection-row";
        const label = html("label"), checkbox = html("input"), name = html("span"), state = html("small");
        checkbox.type = "checkbox"; checkbox.checked = true;
        name.textContent = itemTitle(item) || `文献 ${entry.id}`;
        state.textContent = "待处理";
        checkbox.addEventListener("change", () => { if (!busy) { entry.checked = checkbox.checked; updateSelectionCount(); refresh(); } });
        label.append(checkbox, name); row.append(label, state); list.append(row);
        selectionRows.set(entry.id, { row, state, checkbox });
      }
      updateSelectionCount(); refresh();
    };
    const initialArgs = args?.wrappedJSObject || args;
    window.siLoadSelection(initialArgs?.selectedItemIDs || (window.siSelectedItemID ? [window.siSelectedItemID] : app.getSelectedItemIDs()));
    document.getElementById("si-selection-refresh").addEventListener("click", () => window.siLoadSelection(app.getSelectedItemIDs()));
    for (const [id, checked] of [["si-selection-all", true], ["si-selection-none", false]]) {
      document.getElementById(id).addEventListener("click", () => {
        if (busy) return;
        selection.forEach(entry => { entry.checked = checked; selectionRows.get(entry.id).checkbox.checked = checked; });
        updateSelectionCount(); refresh();
      });
    }
    profileField.addEventListener("change", () => {
      app.setActiveProfile(Number(profileField.value));
      refresh();
      status.textContent = `已切换到${app.getProfiles()[app.activeProfile() - 1].name}。`;
    });
    window.addEventListener("focus", () => {
      if (!busy) {
        const currentIDs = app.getSelectedItemIDs?.() || [];
        if (currentIDs.length && JSON.stringify(currentIDs) !== JSON.stringify(selection.map(s => s.id))) {
          window.siLoadSelection(currentIDs);
        } else {
          refresh();
        }
        renderTasks();
      }
    });

    const setQueueBusy = value => {
      busy = value;
      document.getElementById("si-dialog-pause").hidden = !value;
      document.getElementById("si-dialog-pause").disabled = !value;
      document.getElementById("si-batch-resume").disabled = value;
      for (const id of ["si-thinking", "si-output-limit", "si-selection-refresh", "si-selection-all", "si-selection-none", "si-summary-type", "si-prompt-preset", "si-dashboard-profile", "si-summary-prompt", "si-prompt-save", "si-prompt-reset"]) document.getElementById(id).disabled = value;
      selectionRows.forEach(row => { row.checkbox.disabled = value; });
      updateSelectionCount();
    };
    const requestPause = () => {
      if (currentJobID) app.cancelDashboardJob(currentJobID);
    };
    document.getElementById("si-batch-stop").addEventListener("click", requestPause);
    document.getElementById("si-dialog-pause").addEventListener("click", requestPause);

    let displayedJobID = null, displayedResultRevision = -1, launching = false;
    let attachmentID = null;
    const openAnnotation = document.getElementById("si-open-annotation");
    openAnnotation.addEventListener("click", async () => {
      if (!attachmentID) return;
      try { await app.openPaperAnnotation(attachmentID); }
      catch (error) { status.textContent = app.describeError(error); }
    });
    const batchResultViews = new Map();
    const stateLabels = { queued: "等待中", running: "处理中", partial: "未完成（已保存）", completed: "已完成", failed: "失败", skipped: "重复跳过", stopped: "已暂停 / 未执行" };
    const renderResults = job => {
      if (displayedResultRevision === job.resultRevision) return;
      displayedResultRevision = job.resultRevision;
      const data = JSON.parse(app.getDashboardJobResults(job.id));
      attachmentID = job.kind === "annotation" ? data.result?.attachmentID : null;
      openAnnotation.hidden = !attachmentID;
      if (job.kind === "batch") {
        const keep = new Set(data.items.map(event => event.itemID));
        for (const id of batchResultViews.keys()) if (!keep.has(id)) batchResultViews.delete(id);
        for (const event of data.items) {
          const previous = batchResultViews.get(event.itemID);
          if (previous && previous.previewOmitted === !!event.previewOmitted) continue;
          const details = html("details"), heading = html("summary"), message = html("p");
          details.className = "si-batch-result"; details.open = true;
          heading.textContent = `${event.title || `文献 ${event.itemID}`} · ${stateLabels[event.status] || event.status}`;
          message.textContent = event.message + (event.previewOmitted ? " 完整结果请在文献中查看。" : "");
          details.append(heading, message);
          if (event.result?.markdown) { const content = html("div"); app.renderMarkdown(content, event.result.markdown); details.append(content); }
          for (const h of event.result?.highlights || []) {
            const quote = html("blockquote"); quote.textContent = `【${h.category}】第 ${h.pageLabel} 页：${h.text}`; details.append(quote);
          }
          batchResultViews.set(event.itemID, { details, previewOmitted: !!event.previewOmitted });
        }
        resultView.replaceChildren();
        resultView.append(...data.items.map(event => batchResultViews.get(event.itemID).details));
        return;
      }
      resultView.replaceChildren();
      if (data.result?.markdown) {
        app.renderMarkdown(resultView, data.result.markdown);
      } else if (data.result?.highlights) {
        const title = html("p"); title.textContent = data.result.message; resultView.append(title);
        for (const h of data.result.highlights) {
          const entry = html("div"), label = html("strong"), quote = html("blockquote");
          entry.className = "si-highlight-result"; entry.style.borderLeftColor = h.color;
          label.textContent = `【${h.category}】第 ${h.pageLabel} 页`; quote.textContent = h.text;
          entry.append(label, quote); resultView.append(entry);
        }
      }
    };
    const renderJob = json => {
      if (window.closed) return;
      const job = JSON.parse(json);
      if (!job) return;
      const isNew = displayedJobID !== job.id, running = job.status === "running";
      if (isNew) {
        setText(status, "");
        displayedJobID = job.id; displayedResultRevision = -1;
        batchResultViews.clear();
        // Active jobs restore their captured controls; old results must not
        // replace the new library selection or the user's current prompt.
        busy = false;
        if (running) {
          if (job.kind !== "extract" && !launching) {
            rememberDraft(); typeField.value = job.type;
            if (job.type === "paper_summary") currentPreset = job.promptPreset || "general";
            loadPrompt();
            if (job.type !== "auto_highlight") promptField.value = app.getDashboardJobPrompt(job.id);
          }
          window.siLoadSelection(job.ids);
        }
      }
      currentJobID = running ? job.id : null;
      if (isNew || busy !== running) setQueueBusy(running);
      const stop = document.getElementById("si-batch-stop");
      stop.hidden = !running; stop.disabled = !running || job.cancelling;
      const pause = document.getElementById("si-dialog-pause");
      pause.disabled = !running || job.cancelling;
      setText(stop, "暂停任务");
      setText(pause, stop.textContent);
      setText(document.getElementById("si-summary-progress"), job.message);
      setText(document.getElementById("si-summary-dialog-title"), job.title);
      setText(document.getElementById("si-summary-dialog-hint"), job.hint);
      const banner = document.getElementById("si-job-status");
      banner.hidden = false; banner.dataset.status = job.status;
      const titles = job.ids.slice(0, 2).map(id => itemTitle(Zotero.Items.get(id)) || `文献 ${id}`);
      const context = titles.join("、") + (job.ids.length > 2 ? ` 等 ${job.ids.length} 篇` : "");
      setText(document.getElementById("si-job-message"), `${job.title} · ${context}\n${job.message}`);
      for (const entry of job.rows) {
        const view = selectionRows.get(entry.itemID);
        if (!view) continue;
        setText(view.state, stateLabels[entry.status] || entry.status);
        if (view.row.dataset.status !== entry.status) view.row.dataset.status = entry.status;
      }
      renderResults(job); renderTasks(); renderBatchResume();
      const dialog = document.getElementById("si-summary-dialog");
      // Only a new launch in this window opens a modal. Replayed snapshots and
      // completion after dismissing it remain visible in the inline status.
      if (isNew && launching && !dialog.open) dialog.showModal();
    };
    const launch = kind => {
      if (busy) return;
      if (!pickedIDs().length) { status.textContent = "请先在文献列表中选择条目。"; return; }
      try {
        launching = true;
        app.startDashboardJob(JSON.stringify({ kind, ids: pickedIDs(), type: typeField.value, config: taskConfig(), prompt: promptField.value, promptPreset: currentPreset }));
      } catch (error) { status.textContent = app.describeError(error); }
      finally { launching = false; }
    };
    const summarize = () => launch("summary");

    const renderBatchResume = () => {
      const queue = app.getBatchQueue?.();
      const button = document.getElementById("si-batch-resume");
      button.hidden = !queue?.pendingIDs?.length;
      button.disabled = busy;
      if (queue?.pendingIDs?.length) button.textContent = `继续批处理（${queue.pendingIDs.length} 篇）`;
    };
    document.getElementById("si-batch-resume").addEventListener("click", async () => {
      const queue = app.getBatchQueue?.();
      if (busy || !queue?.pendingIDs?.length) return;
      rememberDraft();
      typeField.value = queue.type;
      if (queue.type === "paper_summary") currentPreset = queue.promptPreset || "general";
      app.saveLastSummaryType?.(queue.type);
      if (queue.profileSlot) app.setActiveProfile(queue.profileSlot);
      if (queue.settings) app.saveTaskSettings?.(queue.type, queue.settings);
      loadPrompt();
      if (queue.prompt && queue.type !== "auto_highlight") promptField.value = queue.prompt;
      window.siLoadSelection(queue.pendingIDs);
      launch("resume-batch");
    });
    renderBatchResume();
    const unsubscribe = app.subscribeDashboardJob(renderJob);
    window.addEventListener("unload", () => { unsubscribe(); }, { once: true });

    const copyCodexText = async text => {
      if (typeof Components !== "undefined" && Components.classes?.["@mozilla.org/widget/clipboardhelper;1"]) {
        Components.classes["@mozilla.org/widget/clipboardhelper;1"].getService(Components.interfaces.nsIClipboardHelper).copyString(text);
      } else await navigator.clipboard.writeText(text);
    };
    const bridgePanel = document.getElementById("si-codex-panel");
    const bridgeStatus = document.getElementById("si-codex-bridge-status");
    const bridgeFolder = document.getElementById("si-codex-bridge-folder");
    const bridgeTasks = document.getElementById("si-codex-bridge-tasks");
    const bridgeEnable = document.getElementById("si-codex-bridge-enable");
    const bridgeDisable = document.getElementById("si-codex-bridge-disable");
    const bridgeRefresh = document.getElementById("si-codex-bridge-refresh");
    const bridgeCopy = document.getElementById("si-codex-bridge-copy");
    const bridgeSupported = typeof app.getCodexBridgeStatus === "function" && typeof app.setCodexBridgeEnabled === "function";
    let bridgeDisposed = false, bridgeBusy = false, bridgeEnabled = false, bridgeRows = "";
    const bridgeControls = () => {
      bridgeEnable.disabled = !bridgeSupported || bridgeBusy || bridgeEnabled;
      bridgeDisable.disabled = !bridgeSupported || bridgeBusy || !bridgeEnabled;
      bridgeRefresh.disabled = !bridgeSupported || bridgeBusy;
      bridgeCopy.disabled = !bridgeFolder.value;
    };
    const renderBridge = data => {
      if (bridgeDisposed) return;
      bridgeEnabled = data.enabled === true;
      bridgeFolder.value = typeof data.folder === "string" ? data.folder : "";
      bridgeStatus.textContent = (bridgeEnabled ? "本地连接已启用。" : "本地连接已停用。") + (data.lastError ? "\n" + data.lastError : "");
      const tasks = (Array.isArray(data.tasks) ? data.tasks : []).slice(0, 20);
      const key = JSON.stringify(tasks.map(task => [task.taskID, task.title, task.taskType, task.status, task.error, task.storageWarning, task.result?.itemID]));
      if (bridgeRows !== key) {
        bridgeRows = key; bridgeTasks.replaceChildren();
        if (!tasks.length) { const empty = html("p"); empty.textContent = "尚无阅读任务。"; bridgeTasks.append(empty); }
        for (const task of tasks) {
          const row = html("div"), title = html("strong"), detail = html("small");
          row.className = "si-task-row"; row.dataset.status = task.status;
          title.textContent = task.title || "未命名文献";
          const type = { paper_summary: "文献总结", table_summary: "表格总结", paper_annotation: "双栏批注 HTML" }[task.taskType] || "文献阅读";
          detail.textContent = `${{ preparing: "准备中", ready: "等待 Codex 阅读", completed: "已完成", failed: "失败" }[task.status] || "状态未知"} · ${type}`;
          row.append(title, detail);
          if (task.error) { const error = html("p"); error.textContent = task.error; row.append(error); }
          if (task.storageWarning) { const warning = html("p"); warning.textContent = task.storageWarning; row.append(warning); }
          if (task.status === "completed" && task.result?.itemID && typeof app.openCodexBridgeResult === "function") {
            const open = html("button"); open.type = "button"; open.textContent = "打开结果";
            open.addEventListener("click", async () => {
              if (bridgeDisposed || open.disabled) return;
              open.disabled = true;
              try { await app.openCodexBridgeResult(task.taskID); }
              catch (error) { if (!bridgeDisposed) bridgeStatus.textContent = app.describeError(error); }
              finally { if (!bridgeDisposed) open.disabled = false; }
            });
            row.append(open);
          }
          bridgeTasks.append(row);
        }
      }
      bridgeControls();
    };
    const refreshBridge = async enabled => {
      if (bridgeDisposed || bridgeBusy || !bridgeSupported) return;
      bridgeBusy = true; bridgeControls();
      try { renderBridge(typeof enabled === "boolean" ? await app.setCodexBridgeEnabled(enabled) : await app.getCodexBridgeStatus()); }
      catch (error) { if (!bridgeDisposed) bridgeStatus.textContent = app.describeError(error); }
      finally { bridgeBusy = false; if (!bridgeDisposed) bridgeControls(); }
    };
    if (bridgeStatus && bridgeFolder && bridgeTasks && bridgeEnable && bridgeDisable && bridgeRefresh && bridgeCopy) {
      bridgeEnable.addEventListener("click", () => refreshBridge(true));
      bridgeDisable.addEventListener("click", () => refreshBridge(false));
      bridgeRefresh.addEventListener("click", () => refreshBridge());
      bridgeCopy.addEventListener("click", async () => {
        if (!bridgeFolder.value || bridgeDisposed) return;
        try { await copyCodexText(bridgeFolder.value); if (!bridgeDisposed) bridgeStatus.textContent = "连接目录已复制。"; }
        catch (_) { if (!bridgeDisposed) { bridgeFolder.focus(); bridgeFolder.select(); bridgeStatus.textContent = "自动复制失败，连接目录已选中，请按 Ctrl+C 复制。"; } }
      });
      bridgePanel?.addEventListener("toggle", () => { if (bridgePanel.open) refreshBridge(); });
      bridgeControls();
      if (bridgeSupported) refreshBridge();
      else bridgeStatus.textContent = "当前版本未提供本地连接，可继续使用下方手动导出和导入。";
    }
    const bridgeTimer = bridgeSupported && window.setInterval ? window.setInterval(() => {
      if (bridgePanel?.open) refreshBridge();
    }, 3000) : null;
    window.addEventListener("unload", () => { bridgeDisposed = true; if (bridgeTimer != null) window.clearInterval(bridgeTimer); }, { once: true });

    let codexBusy = false;
    for (const action of ["export", "copy", "import"]) {
      document.getElementById(`si-codex-${action}`)?.addEventListener("click", async () => {
        const status = document.getElementById("si-codex-status");
        const ids = pickedIDs();
        if (codexBusy || busy) { status.textContent = "请等待当前任务完成。"; return; }
        if (ids.length !== 1) { status.textContent = "请只勾选一篇文献或 PDF。"; return; }
        codexBusy = true;
        status.textContent = action !== "import" ? "正在读取本地 PDF 正文…" : "正在导入阅读结果…";
        const type = typeField.value;
        try {
          const output = await app.codexReading(ids[0], action, promptField.value, type);
          if (action === "copy") {
            const preview = document.getElementById("si-codex-prompt");
            preview.value = output; preview.hidden = false;
            try {
              await copyCodexText(output);
              status.textContent = `已复制${app.codexTaskLabel(type)}提示词，直接粘贴到 Codex。完成后选择相同分析类型，点击“导入 Codex 结果”。`;
            } catch (_) {
              preview.focus(); preview.select();
              status.textContent = "自动复制失败，提示词已显示并选中，请按 Ctrl+C 复制。";
            }
          } else status.textContent = output;
        }
        catch (error) { status.textContent = app.describeError(error); }
        finally { codexBusy = false; }
      });
    }
    summaryButton.addEventListener("click", summarize);
    document.getElementById("si-job-details").addEventListener("click", () => {
      const dialog = document.getElementById("si-summary-dialog");
      if (!dialog.open) dialog.showModal();
    });
    document.getElementById("si-summary-dialog-close").addEventListener("click", () => document.getElementById("si-summary-dialog").close());
    extractButton.addEventListener("click", () => launch("extract"));
    document.getElementById("mineru-dashboard-preferences").addEventListener("click", () => app.openPreferences());
  }, { once: true });
})();
