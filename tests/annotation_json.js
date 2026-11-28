const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

(async () => {
  let bodies = [], calls = 0;
  const context = vm.createContext({ AbortController, setTimeout, clearTimeout,
    SIError: { describe: e => e.message }, LLMUsage: { record() {} },
    fetch: async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return { ok: true, headers: { get: () => 'application/json' }, json: async () => ({
        choices: [{ message: { content: ++calls === 1 ? '{"formula":"\\alpha"}' : '{"paragraphs":[]}' }, finish_reason: 'stop' }]
      }) };
    }
  });
  for (const file of ['llm_client.js', 'paper_annotation.js']) {
    vm.runInContext(fs.readFileSync('plugin_src/chrome/content/scripts/' + file, 'utf8'), context);
  }
  const config = { llmApiBase: 'https://generativelanguage.googleapis.com/v1beta/openai', llmModel: 'gemini-test', llmApiKey: 'test' };
  const model = { prompt: '阅读提示', config };
  const result = await context.SIPaperAnnotation.request('输出 JSON', { passages: [] }, model);
  assert.equal(result.paragraphs.length, 0);
  assert.equal(calls, 2);
  assert.ok(bodies.every(body => body.response_format.type === 'json_object'));
  assert.equal(bodies[1].messages[1].content, bodies[0].messages[1].content);
  assert.match(bodies[1].messages.at(-1).content, /转义/);
  bodies = []; calls = 1;
  await context.LLMClient.complete([], config);
  assert.equal(bodies[0].response_format, undefined, 'ordinary chat stays unchanged');

  let attempts = 0;
  context.LLMClient.complete = async () => { attempts++; return 'invalid'; };
  await assert.rejects(context.SIPaperAnnotation.request('', {}, model), /已自动重试一次仍失败/);
  assert.equal(attempts, 2);
  attempts = 0;
  context.LLMClient.complete = async () => { attempts++; throw Error('HTTP 429'); };
  await assert.rejects(context.SIPaperAnnotation.request('', {}, model), /HTTP 429/);
  assert.equal(attempts, 1, 'quota failures must not be retried');
  attempts = 0;
  context.LLMClient.complete = async () => { attempts++; const error = Error('cancelled'); error.name = 'AbortError'; throw error; };
  await assert.rejects(context.SIPaperAnnotation.request('', {}, model), e => e.name === 'AbortError');
  assert.equal(attempts, 1);
  console.log('Annotation JSON: format mode, escaped-formula recovery, bounded retry, quota/cancellation propagation passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
