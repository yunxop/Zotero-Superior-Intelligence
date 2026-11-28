const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const http = require('node:http');
const { once } = require('node:events');

(async () => {
  const records = [];
  const ctx = vm.createContext({ URL, fetch, AbortController, setTimeout, clearTimeout, TextDecoder,
    LLMUsage: { record: (usage, slot) => records.push({ usage, slot }) } });
  for (const file of ['error_utils', 'llm_client', 'anthropic_messages']) {
    vm.runInContext(fs.readFileSync('plugin_src/chrome/content/scripts/' + file + '.js', 'utf8'), ctx);
  }
  const protocol = ctx.AnthropicMessages;
  assert.equal(protocol.endpoint('https://api.anthropic.com'), 'https://api.anthropic.com/v1/messages');
  for (const suffix of ['', '/', '/v1/', '/v1/messages/']) {
    assert.equal(protocol.endpoint('http://localhost:15721/proxy' + suffix), 'http://localhost:15721/proxy/v1/messages');
  }
  const received = [];
  let respond;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ path: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks)) });
    respond(res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const config = { llmApiBase: 'http://127.0.0.1:' + server.address().port + '/v1/', llmApiKey: 'local-placeholder',
      llmProvider: 'anthropic', llmModel: 'proxy-alias', llmSlot: 5 };
    const messages = [
      { role: 'system', content: 'one' }, { role: 'system', content: 'two' },
      { role: 'user', content: 'first' }, { role: 'assistant', content: 'reply' }, { role: 'user', content: 'next' }
    ];
    const call = (opts, changes) => ctx.LLMClient.complete(messages, { ...config, ...changes }, opts);
    const reply = { type: 'message', content: [{ type: 'thinking', thinking: 'ignored' },
      { type: 'text', text: '你' }, { type: 'text', text: '好' }], stop_reason: 'end_turn',
      usage: { input_tokens: 3, cache_creation_input_tokens: 2, cache_read_input_tokens: 1, output_tokens: 4 } };
    const json = value => res => { res.setHeader('content-type','application/json'); res.end(JSON.stringify(value)); };
    respond = json(reply);
    assert.equal(await call({temperature: 0}), '你好');
    const request = received[0];
    assert.equal(request.path, '/v1/messages');
    assert.equal(request.headers['x-api-key'], 'local-placeholder');
    assert.equal(request.headers['anthropic-version'], '2023-06-01');
    assert.equal(request.headers.authorization, undefined);
    assert.deepEqual(request.body, { system:'one\n\ntwo', messages: messages.slice(2), model:'proxy-alias',
      max_tokens:4096, stream:false, temperature:0 });
    assert.equal(records[0].usage.total_tokens,10);
    assert.equal(records[0].slot,5);
    const delta = text => ({ type:'content_block_delta', delta:{type:'text_delta',text} });
    const events = [
      { type:'message_start',message:{usage:{input_tokens:5,output_tokens:0}} },
      { type:'ping' }, { type:'content_block_delta',delta:{type:'thinking_delta',thinking:'hidden'} },
      delta('文'),delta('本'),{ type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:2} },
      { type:'message_stop' }
    ];
    const sse = parts => res => {
      res.setHeader('content-type','text/event-stream');
      const encoded = Buffer.from(parts.map(p=>'event: '+p.type+'\r\ndata: '+JSON.stringify(p)+'\r\n\r\n').join(''));
      const cut = encoded.indexOf(Buffer.from('文')) + 1;
      res.write(encoded.subarray(0,cut)); setImmediate(()=>res.end(encoded.subarray(cut)));
    };
    respond = sse(events);
    const paints = [];
    assert.equal(await call({stream:true,onStream:(delta,full)=>paints.push([delta,full])},
      { anthropicMaxTokens:3000,llmMaxTokens:8192 }), '文本');
    assert.deepEqual(paints,[['文','文'],['本','文本']]);
    assert.equal(received.at(-1).body.max_tokens,3000);
    assert.equal(records.at(-1).usage.total_tokens,7);
    respond = sse(events.slice(0,-1));
    await assert.rejects(call({stream:true}),/message_stop/);
    respond = sse([delta('partial'),{type:'error',error:{message:'gateway offline'}}]);
    await assert.rejects(call({stream:true}),/gateway offline/);
    respond = res => { res.statusCode=403; json({error:{message:'mapping denied'}})(res); };
    await assert.rejects(call(),/403.*mapping denied/);
    respond = json({...reply,stop_reason:'max_tokens'});
    await assert.rejects(call(),/输出上限/);
    assert.match(await call({allowPartial:true}),/未完成/);
    await assert.rejects(call({}, {llmApiKey:' '}),/占位/);
    await assert.rejects(call({}, {anthropicMaxTokens:0}),/正整数/);
    console.log('Anthropic Messages passed: loopback HTTP, headers, payload, JSON, SSE, termination, errors, limits and usage.');
  } finally { server.close(); server.closeAllConnections(); }
})().catch(error=>{ console.error(error); process.exitCode=1; });
