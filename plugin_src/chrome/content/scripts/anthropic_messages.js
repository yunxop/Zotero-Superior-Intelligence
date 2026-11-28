// Anthropic Messages wire format, shared by official and local Claude gateways.
var AnthropicMessages = {
  outputLimit(config) {
    const cap = Number(config.anthropicMaxTokens ?? config.llmMaxTokens ?? 4096);
    const taskLimit = Number(config.llmMaxTokens ?? cap);
    if (![cap, taskLimit].every(value => Number.isSafeInteger(value) && value > 0)) {
      throw new Error("Anthropic Max Tokens 必须是正整数。");
    }
    return Math.min(cap, taskLimit);
  },

  endpoint(base) {
    const url = new URL(String(base || "https://api.anthropic.com").trim());
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error("请填写有效的 Anthropic HTTP 或 HTTPS Base URL。");
    }
    const path = url.pathname.replace(/\/+$/, "");
    url.pathname = path.endsWith("/v1/messages") ? path : path + (path.endsWith("/v1") ? "/messages" : "/v1/messages");
    return url.href;
  },

  async complete(messages, config, options) {
    const { signal, stream = false, onStream = () => {}, onUsage = () => {} } = options;
    const key = String(config.llmApiKey || "").trim();
    const model = String(config.llmModel || "").trim();
    if (!key) throw new Error("请填写 Anthropic API Key。本地代理可填写非空占位字符串。");
    if (!model) throw new Error("请填写 Claude 模型名或代理映射的模型别名。");
    const system = [], turns = [];
    for (const { role, content } of messages) {
      if (role === "system" && typeof content === "string") system.push(content);
      else if (role === "user" || role === "assistant") turns.push({ role, content });
      else throw new Error("Anthropic 请求包含不支持的消息角色或系统消息格式。");
    }
    const body = { model, max_tokens: this.outputLimit(config), messages: turns, stream };
    if (system.length) body.system = system.join("\n\n");
    const temperature = options.temperature ?? config.temperature;
    if (temperature != null) body.temperature = temperature;
    const url = this.endpoint(config.llmApiBase);
    let response;
    try {
      response = await LLMClient.awaitWithSignal(fetch(url, {
        method: "POST", signal, headers: { "Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
        body: JSON.stringify(body)
      }), signal);
    } catch (error) {
      LLMClient.throwIfAborted(signal);
      throw new Error("Anthropic 连接失败：" + SIError.describe(error), { cause: error });
    }
    const serviceError = (value, status) => {
      const detail = value?.error?.message ?? value?.message ?? value?.error ?? value;
      const message = SIError.describe(String(detail || "服务端未提供错误详情").split(key).join("[已隐藏]"));
      const error = new Error("Anthropic 请求失败" + (status ? " (HTTP " + status + ")" : "") + "：" + message.slice(0, 600));
      if (status) error.status = status;
      return error;
    };
    if (!response.ok) {
      let detail = await LLMClient.awaitWithSignal(response.text(), signal);
      try { detail = JSON.parse(detail); } catch (_) {}
      throw serviceError(detail, response.status);
    }
    let answer = "", reason = null, usage = null;
    const append = text => {
      if (typeof text !== "string") throw new Error("Anthropic 返回了无效的文本片段。");
      if (text) { answer += text; onStream(text, answer); }
    };
    if (stream && response.body?.getReader && !/application\/json/i.test(response.headers.get("content-type") || "")) {
      const stopped = await LLMClient.readEvents(response, signal, (event, payload) => {
        if (!payload && event !== "error") return;
        let part;
        try { part = JSON.parse(payload); }
        catch (_) { if (event === "error") throw serviceError(payload); throw new Error("Anthropic 流式响应包含无效 JSON。"); }
        const type = part.type || event;
        if (event === "error" || type === "error") throw serviceError(part);
        if (type === "message_start") usage = part.message?.usage || null;
        if (type === "content_block_start" && part.content_block?.type === "text") append(part.content_block.text);
        if (type === "content_block_delta" && part.delta?.type === "text_delta") append(part.delta.text);
        if (type === "message_delta") {
          reason = part.delta?.stop_reason ?? reason;
          if (part.usage) usage = { ...usage, ...part.usage };
        }
        return type === "message_stop";
      });
      if (!stopped) throw new Error("Anthropic 流式响应提前结束，缺少 message_stop。");
    } else {
      const result = await LLMClient.awaitWithSignal(response.json(), signal);
      if (result.error) throw serviceError(result);
      if (!Array.isArray(result.content)) throw new Error("Anthropic 响应缺少 content 数组，请核对代理协议。");
      for (const block of result.content) if (block.type === "text") append(block.text);
      reason = result.stop_reason;
      usage = result.usage;
    }
    LLMClient.throwIfAborted(signal);
    let totals = null;
    if (usage && (usage.input_tokens != null || usage.output_tokens != null)) {
      const prompt = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
      const completion = usage.output_tokens || 0;
      totals = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
      if (usage.cache_read_input_tokens != null) totals.prompt_tokens_details = { cached_tokens: usage.cache_read_input_tokens };
    }
    LLMUsage.record(totals, config.llmSlot || 1);
    onUsage(totals);
    if (reason === "max_tokens") {
      if (!options.allowPartial || !answer.trim()) throw new Error("Claude 达到输出上限，结果不完整。请调整 Max Tokens 后重试。");
      options.onIncomplete?.();
      return "> **未完成**：已达到本次输出上限。\n\n" + answer;
    }
    if (reason && !["end_turn", "stop_sequence"].includes(reason)) throw new Error("Claude 未正常完成回答（" + reason + "）。");
    if (!answer.trim()) throw new Error("Claude 没有返回文本，请检查模型名称及接口地址。");
    return answer;
  }
};
