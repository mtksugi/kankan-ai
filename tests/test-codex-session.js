import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {prepareRequest} from '../server/providers.js';
import {decodeCodexSession} from '../server/providers/codex-session.js';

const thread = {id:3, result:{thread:{id:'thread'}, model:'initial'}};
const turn = {id:4, result:{turn:{id:'turn'}}};
const note = (method, params = {}) => ({method, params:{threadId:'thread', turnId:'turn', ...params}});
const item = (id,text,phase='final_answer') => ({type:'agentMessage',id,text,phase});
const delta = (id,text) => note('item/agentMessage/delta',{itemId:id,delta:text});
const done = items => ({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed',items}}});

test('App Server streams the selected turn, excludes commentary and records matching reroutes', async () => {
  const models = [];
  const events = [thread,
    note('model/rerouted',{turnId:'other',toModel:'wrong'}),
    note('model/rerouted',{threadId:'other',toModel:'wrong'}),
    note('model/rerouted',{toModel:'first switch'}), turn,
    note('item/started',{item:item('c','','commentary')}), delta('c','調べます。'),
    note('item/completed',{item:item('c','調べます。','commentary')}),
    delta('one','日'), note('error',{willRetry:true,error:{message:'retrying'}}),
    note('model/rerouted',{toModel:'second switch'}),
    note('item/completed',{item:item('one','日本')}), done([item('c','調べます。','commentary'),item('one','日本'),item('two','語')])];
  const stream=decodeCodexSession(events,(name,source)=>models.push([name,source]));
  assert.deepEqual(await stream.next(), {value:'日',done:false});
  assert.deepEqual(await Array.fromAsync(stream), ['本','語']);
  assert.deepEqual(models,[['initial','session'],['first switch','rerouted'],['second switch','rerouted']]);
});

test('App Server honors only a matching terminal turn and preserves failure classification', async () => {
  const read = events => Array.fromAsync(decodeCodexSession(events));
  await assert.rejects(read([thread,turn,delta('one','partial')]), /実行情報/);
  await assert.rejects(read([thread,turn,note('turn/completed',{turnId:undefined,turn:{id:'other',status:'completed'}})]), /実行情報/);
  await assert.rejects(read([thread,turn,done([])]), /表示できる/);
  await assert.rejects(read([thread,turn,note('error',{willRetry:false,error:{codexErrorInfo:'usageLimitExceeded'}})]), error=>error.code==='quota');
  await assert.rejects(read([thread,turn,note('turn/completed',{turn:{id:'turn',status:'interrupted'}})]));
  await assert.rejects(read([{id:3,error:{message:'user not authenticated'}}]), error=>error.code==='auth');
});

test('session setup uses a private thread with the actual images and only the scoped MCP', async () => {
  const cwd = await mkdtemp(join(tmpdir(),'kankan-codex-test-'));
  try {
    const context={root:{text:'質問',articles:[],images:[{type:'image/png',data:'aW1hZ2U='}]},memory:[],history:[]};
    const req = await prepareRequest('chatgpt',context,cwd);
    assert.ok(req.appServer);
    assert.equal(req.env.OPENAI_API_KEY,undefined);
    const initialized=req.nextInput({id:1,result:{}}).trim().split('\n').map(line=>JSON.parse(line));
    assert.deepEqual(initialized.map(e=>e.method),['initialized','config/read']);
    const {params} = JSON.parse(req.nextInput({id:2,result:{config:{mcp_servers:{other:{command:'false'}}}}}));
    assert.deepEqual(params.config.mcp_servers,{other:{enabled:false}});
    assert.equal(params.ephemeral,true);
    assert.equal(params.sandbox,'read-only');
    assert.equal(params.approvalPolicy,'never');
    assert.equal(params.modelProvider,'openai');
    const start=JSON.parse(req.nextInput(thread));
    assert.equal(start.params.threadId,'thread');
    const [text,image]=start.params.input;
    assert.match(text.text,/質問/);assert.doesNotMatch(text.text,/KANKAN_MODEL/);
    assert.equal(image.type,'localImage');
    assert.equal(await readFile(image.path,'utf8'),'image');
    for (const extra of [{model:'chosen',explicitModel:true},{purpose:'side-chat'},{purpose:'theme-title'}]) {
      const other = await prepareRequest('chatgpt',{...context,...extra},cwd);
      assert.ok(other.args.includes('exec'));
      assert.equal(other.modelMarker,null);
    }
  } finally {await rm(cwd,{recursive:true,force:true})}
});
