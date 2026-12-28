import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {prepareRequest, decodeResponse} from '../server/providers.js';
import {loginClaude, runEvents} from '../server/providers/process.js';

test('Claude login runs only auth login in a disposable directory and stops on abort', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kankan-login-test-'));
  const path = process.env.PATH;
  t.after(async () => {
    process.env.PATH = path;
    await rm(dir, {recursive:true, force:true});
  });
  process.env.PATH = dir;
  const cli = join(dir, 'claude');
  await writeFile(cli, `#!/bin/sh
    [ "$#" = 2 ] && [ "$1" = auth ] && [ "$2" = login ] || exit 2
    echo 'private URL'
    pwd > "$0.cwd"
  `, {mode:0o700});
  await loginClaude(new AbortController().signal);
  const cwd = (await readFile(cli + '.cwd', 'utf8')).trim();
  await assert.rejects(readFile(cwd), {code:'ENOENT'});
  await writeFile(cli, '#!/bin/sh\necho "private URL" >&2\nexit 1\n');
  await assert.rejects(loginClaude(new AbortController().signal), /^Error: Claude login failed$/);
  await writeFile(cli, '#!/bin/sh\nexec /bin/sleep 30\n');
  await assert.rejects(loginClaude(AbortSignal.timeout(100)), {name:'TimeoutError'});
});

const context = {
  root: {text:'topic',articles:[{url:'https://example.org',title:'title',text:'article'}],
    images:[{name:'../../wrong.png',type:'image/png',data:'aW1hZ2U='}]},
  history:[{role:'user',text:'answer me',quote:{text:'selected quote',messageId:'x'}}],
  memory:[{text:'shared profile',sources:[{text:'other thread private text'}]}, {text:'Possible interest',kind:'inferred'}]
};

test('only public fields of the selected history and frozen profile enter provider input', async t => {
  const dir = await mkdtemp(join(tmpdir(),'kankan-test-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const codex = await prepareRequest('chatgpt',{...context,model:'chosen'},dir);
  assert.match(codex.input,/selected quote/);
  assert.deepEqual(JSON.parse(codex.input.split('\n').at(-1)).profile, [
    { text: 'shared profile' }, { text: 'Possible interest', kind: 'inferred' }
  ]);
  assert.doesNotMatch(codex.input,/other thread private text/);
  assert.equal(codex.env.OPENAI_API_KEY,undefined);
  assert.equal((await readFile(codex.args[codex.args.indexOf('--image')+1])).toString(),'image');
  assert.ok(codex.args.includes('forced_login_method="chatgpt"'));

  const claude = await prepareRequest('claude',context,dir);
  const blocks = JSON.parse(claude.input).message.content;
  assert.equal(blocks[1].source.data,context.root.images[0].data);
  assert.match(blocks[0].text,/article/);
  assert.ok(claude.args.includes('--safe-mode'));
  assert.doesNotMatch(claude.input,/other thread private text/);
  assert.equal(claude.env.ANTHROPIC_API_KEY,undefined);

  const agy = await prepareRequest('agy',context,dir);
  assert.deepEqual(agy.requiredImages,[join(await realpath(dir),'image-1.png')]);
  assert.equal(JSON.parse(agy.input).event,'user');
  const policy = JSON.parse(agy.args[agy.args.indexOf('--settings')+1]);
  assert.equal(policy.allowNonWorkspaceAccess,false);
  assert.ok(policy.permissions.deny.includes('command(*)'));
});

const chunks = stream => Array.fromAsync(stream);
test('Codex receives the selected reasoning effort on both model routes and omits an unset override', async () => {
  const root = {text:'topic', articles:[], images:[]};
  for (const model of [null, 'gpt-6.2-astra']) {
    for (const reasoningEffort of [null, 'high']) {
      const req = await prepareRequest('chatgpt', {...context, root, model, reasoningEffort}, tmpdir());
      assert.equal(Boolean(req.appServer), !model);
      const args = req.args.filter(arg => arg.startsWith('model_reasoning_effort='));
      assert.deepEqual(args, reasoningEffort ? ['model_reasoning_effort="high"'] : []);
      if (reasoningEffort) assert.equal(req.args[req.args.indexOf(args[0]) - 1], '-c');
    }
  }
});
test('provider transcripts exclude thinking/tools and emit each answer once', async () => {
  const inputs = {
    chatgpt:[{type:'item.completed',item:{type:'reasoning',text:'private'}},{type:'item.completed',item:{type:'agent_message',text:'hello'}}],
    agy:[{event:'step_update',step_update:{step_type:'agent_response',text_delta:'he'}},{event:'result',result:{status:'SUCCESS',response:'hello'}}],
    claude:[{type:'stream_event',event:{delta:{type:'thinking_delta',thinking:'private'}}},{type:'stream_event',event:{delta:{type:'text_delta',text:'he'}}},{type:'result',subtype:'success',result:'hello'}],
    grok:[{delta:'he'},{delta:'llo'},{final:'hello'}]
  };
  for (const [id,events] of Object.entries(inputs)) {
    assert.equal((await chunks(decodeResponse(id,{},events))).join(''),'hello');
  }
});

test('agy image guidance requires the CLI to actually open every supplied image', async () => {
  const request = {requiredImages:['/tmp/one.png','/tmp/two.png']};
  const done = {event:'result',result:{status:'SUCCESS',response:'seen'}};
  const viewed = path => ({event:'step_update',step_update:{step_type:'tool',state:'DONE',tool_name:'view_file',tool_info:{parameters:{AbsolutePath:path}}}});
  await assert.rejects(chunks(decodeResponse('agy',request,[viewed('/tmp/one.png'),done])),/画像/);
  const liveRead = {event:'step_update',step_update:{step_type:'tool',state:'DONE',tool_name:'read_file',tool_info:{parameters:{Path:'/tmp/two.png'}}}};
  assert.deepEqual(await chunks(decodeResponse('agy',request,[viewed('/tmp/one.png'),liveRead,done])),['seen']);
});

test('quota errors are classified without storing diagnostic contents', async () => {
  const events = [{type:'result',subtype:'error_during_execution',errors:['429 private-token']}];
  await assert.rejects(chunks(decodeResponse('claude',{},events)), error => error.code === 'quota' && !error.message.includes('private-token'));
});

function runNode(code, signal = new AbortController().signal) {
  return runEvents({command:process.execPath,args:['-e',code],name:'fixture',env:{},cwd:tmpdir(),input:''},signal);
}
test('JSONL handles UTF-8 and incomplete lines across real process chunks', async () => {
  const code = 'const b=Buffer.from(JSON.stringify({text:"日本語"}));process.stdout.write(b.subarray(0,10));setTimeout(()=>process.stdout.write(b.subarray(10)),30);';
  assert.deepEqual(await chunks(runNode(code)),[{text:'日本語'}]);
});

test('timeouts cancel a process that ignores SIGTERM and emits no complete events', async () => {
  const signal = AbortSignal.timeout(150);
  const child = runNode('process.on("SIGTERM",()=>{}); setInterval(()=>{},1000);',signal);
  await assert.rejects(chunks(child), error => error.name === 'TimeoutError');
});

test('a process failure after partial output is reported', async () => {
  const child = runNode('console.log(JSON.stringify({delta:"part"}));console.error("rate limit");process.exitCode=1;');
  const iter = child[Symbol.asyncIterator]();
  assert.deepEqual((await iter.next()).value,{delta:'part'});
  await assert.rejects(iter.next(),error => error.code === 'quota');
});

test('Claude stream and completed blocks preserve only cited, safe source URLs once', async () => {
  const source = url => ({type:'web_search_result_location',url,title:'Source'});
  const text = '根拠は [提出資料](https://example.org/already) にある。';
  const events = [
    {type:'stream_event',event:{delta:{type:'text_delta',text}}},
    {type:'stream_event',event:{delta:{type:'citations_delta',citation:source('https://EXAMPLE.ORG/paper')}}},
    {type:'assistant',message:{content:[
      {type:'text',text,citations:[source('https://example.org/paper'),source('https://example.org/news'),source('https://example.org/already'),
        source('javascript:void(0)'),source('https://user:password@example.org/private')]},
      {type:'web_search_tool_result',content:[{type:'web_search_result',url:'https://example.org/not-cited'}]}
    ]}},
    {type:'result',subtype:'success',result:text}
  ];
  const answer = (await chunks(decodeResponse('claude',{},events))).join('');
  assert.equal(answer,text + '\n\n出典\n\n- https://example.org/paper\n- https://example.org/news');
});

test('explicit model flags, native defaults and Cursor environment precedence', async t => {
  const bare = { ...context, root: { ...context.root, images: [] } };
  for (const id of ['chatgpt', 'claude', 'agy']) {
    const initial = await prepareRequest(id, bare, tmpdir());
    assert.equal(initial.args.includes('--model'), false);
    const selected = await prepareRequest(id, { ...bare, model: 'sample-model' }, tmpdir());
    assert.equal(selected.args[selected.args.indexOf('--model') + 1], 'sample-model');
  }
  const orig = process.env.KANKAN_GROK_MODEL;
  t.after(() => { if (orig === undefined) delete process.env.KANKAN_GROK_MODEL; else process.env.KANKAN_GROK_MODEL = orig; });
  delete process.env.KANKAN_GROK_MODEL;
  const cursorModel = async model => JSON.parse((await prepareRequest('grok', { ...bare, model }, tmpdir())).input).model.id;
  assert.equal(await cursorModel(null), 'grok-4.7');
  process.env.KANKAN_GROK_MODEL = 'env-model';
  assert.equal(await cursorModel(null), 'env-model');
  assert.equal(await cursorModel('chosen'), 'chosen');
});

test('only Claude answer reports supply model identity', async () => {
  const reported = [];
  const events = [
    { type: 'system', subtype: 'init', model: 'requested-alias' },
    { type: 'assistant', parent_tool_use_id: 'tool', message: { model: 'tool-model' } },
    { type: 'assistant', message: { model: '<synthetic>' } },
    { type: 'stream_event', event: { type: 'message_start', message: { model: 'snapshot' } } },
    { type: 'result', subtype: 'success', result: 'ok', modelUsage: { 'other-model': {} } }
  ];
  assert.deepEqual(await chunks(decodeResponse('claude', {}, events, value => reported.push(value))), ['ok']);
  assert.deepEqual(reported, ['snapshot']);
});

test('interactive JSONL client can wait for initialization and stop a long-lived process after its reply', async () => {
  const script = [
    'const readline = require("node:readline").createInterface({ input: process.stdin });',
    'readline.on("line", line => console.log(JSON.stringify({ack: JSON.parse(line).step})));'
  ].join('\n');
  const request = { name: 'fixture', command: process.execPath, args: ['-e', script], cwd: tmpdir(), env: {},
    input: '{"step":1}\n', nextInput: event => event.ack === 1 ? '{"step":2}\n' : undefined };
  const seen = [];
  for await (const event of runEvents(request, AbortSignal.timeout(2000))) {
    seen.push(event.ack);
    if (event.ack === 2) break;
  }
  assert.deepEqual(seen, [1, 2]);
});

test('each unspecified agy and Grok answer asks for a fresh model report in the existing request', async () => {
  const textOnly = { ...context, root: { ...context.root, images: [] } };
  for (const id of ['agy', 'grok']) {
    const initial = await prepareRequest(id, { ...textOnly, history: [] }, tmpdir());
    const reply = await prepareRequest(id, textOnly, tmpdir());
    const retry = await prepareRequest(id, textOnly, tmpdir());
    assert.equal(new Set([initial.modelMarker, reply.modelMarker, retry.modelMarker]).size, 3);
    for (const request of [initial, reply, retry]) {
      assert.ok(request.input.includes(request.modelMarker));
      assert.ok(request.input.includes('UNKNOWN'));
    }
    const specified = await prepareRequest(id, { ...textOnly, explicitModel:true, model:'chosen' }, tmpdir());
    assert.equal(specified.modelMarker, null);
    for (const purpose of ['theme-title', 'side-chat']) {
      const request = await prepareRequest(id, { ...textOnly, purpose }, tmpdir());
      assert.equal(request.modelMarker, null);
      assert.doesNotMatch(request.input, /KANKAN_MODEL/);
    }
  }
  const claude = await prepareRequest('claude', textOnly, tmpdir());
  assert.equal(claude.modelMarker, null);
  assert.doesNotMatch(claude.input, /KANKAN_MODEL/);
});

test('model reports stay outside streamed text, cumulative final events and markdown', async () => {
  const modelMarker = '[[KANKAN_MODEL_abcd1234:';
  const body = '過去の例 [[KANKAN_MODEL_別:別名]]\r\n\r\n```md\n' + '長い文'.repeat(9000) + '\n```';
  for (const [id, name] of [['chatgpt','GPT-6.2'], ['agy','Gemini 4 Neon'], ['grok','Grok 4.7']]) {
    const reported = [];
    const step = text => {
      if (id === 'chatgpt') return { type: 'item.completed', item: { type: 'agent_message', text } };
      if (id === 'agy') return { event:'step_update', step_update:{step_type:'agent_response',text_delta:text} };
      return { delta:text };
    };
    const footer = '\r\n' + modelMarker + name + ']]\n';
    const events = [step(body), ...[...footer].map(step)];
    if (id === 'agy') events.push({event:'result',result:{status:'SUCCESS',response:body + footer}});
    if (id === 'grok') events.push({final:body + footer});
    const stream = decodeResponse(id, {modelMarker}, events, (...args) => reported.push(args));
    const first = await stream.next();
    assert.ok(first.value.startsWith(body.slice(0, 200)));
    assert.equal(first.value + (await chunks(stream)).join(''), body);
    assert.deepEqual(reported, [[name, 'self-reported']]);
  }
});

test('missing, unknown, echoed, broken or interrupted model reports never fabricate an identity', async () => {
  const modelMarker = '[[KANKAN_MODEL_abcd1234:';
  const reports = [];
  const stream = events => decodeResponse('grok', {modelMarker}, events, name => reports.push(name));
  for (const value of ['', 'unknown', 'N/A', 'not disclosed', 'わかりません', 'モデル名', 'MODEL_NAME', 'A'.repeat(150)]) {
    const text = '答え。\n`' + modelMarker + value + ']]`';
    assert.equal((await chunks(stream([{final:text}]))).join(''), '答え。');
  }
  for (const tail of ['\n' + modelMarker + 'Grok', '\n[[KANKAN_MODEL_abcd12', '\n`[[KANKAN_MODEL_abcd12']) {
    assert.equal((await chunks(stream([{final:'答え。' + tail}]))).join(''), '答え。');
  }
  const noReport = '[[\r\n\n# 話題\n\n最後は [';
  assert.equal((await chunks(stream([...noReport].map(delta => ({delta}))))).join(''), noReport);
  const interrupted = stream([{delta:'答え。\n' + modelMarker + 'Grok 4.7'}, {failed:'execution failed'}]);
  assert.deepEqual(await interrupted.next(), {done:false,value:'答え。'});
  await assert.rejects(interrupted.next());
  for (const text of ['部分回答 [', '部分回答\n', '```js\n0\n```']) {
    const partial = stream([{delta:text}, {failed:'execution failed'}]);
    const seen = [];
    await assert.rejects(async () => { for await (const chunk of partial) seen.push(chunk); });
    assert.equal(seen.join(''), text);
  }
  await assert.rejects(chunks(stream([{final:modelMarker + 'Grok 4.7]]'}])), /回答本文/);
  assert.deepEqual(reports, []);
});

test('Claude, Gemini and Cursor receive an effort override only when selected', async () => {
  const base = {...context, root:{text:'test', images:[], articles:[]}};
  for (const reasoningEffort of [null, 'high']) {
    for (const id of ['claude', 'agy']) {
      const {args} = await prepareRequest(id, {...base, reasoningEffort}, tmpdir());
      const i = args.indexOf('--effort');
      assert.equal(i >= 0, Boolean(reasoningEffort));
      if (i >= 0) assert.equal(args[i + 1], reasoningEffort);
    }
    const request = await prepareRequest('grok', {...base, model:'grok-4.7', reasoningEffort}, tmpdir());
    assert.deepEqual(JSON.parse(request.input).model, reasoningEffort
      ? {id:'grok-4.7', params:[{id:'reasoning_effort', value:'high'}]} : {id:'grok-4.7'});
  }
});
