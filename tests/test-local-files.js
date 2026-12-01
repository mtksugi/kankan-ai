import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {prepareRequest} from '../server/providers.js';
import {localPaths} from '../server/providers/local-paths.js';
import {sideContext} from '../server/side-chat.js';

const context = text => ({root:{text,images:[],articles:[]}, history:[], memory:[]});
async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'kankan-files-')));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const project = join(dir, '日本語 project');
  const src = join(project, 'src');
  await mkdir(src, {recursive:true});
  const file = join(src, 'settings.json');
  await writeFile(file, '{"interval":17}');
  const outside = join(dir, 'private.txt');
  await writeFile(outside, 'private');
  await symlink(outside, join(src, 'link'));
  return {dir, project, file, outside};
}

test('only user-authored mentions grant files, including later replies and Japanese quoted paths', async t => {
  const {project, file, outside} = await fixture(t);
  const c = context('見てほしいのは「' + project + '」です。');
  c.root.articles.push({text:outside});
  c.memory.push({text:outside});
  c.history.push({role:'assistant', text:outside}, {role:'user', text:'"' + file + '" を開いて', quote:{text:outside}});
  c.history.push({role:'user',text:'> ' + outside + '\n説明して', quotes:[{start:0,text:outside}]});
  assert.deepEqual((await localPaths(c)).map(x => x.path), [project, file]);
  assert.deepEqual(await localPaths({...c,purpose:'theme-title'}), []);
  assert.deepEqual(await localPaths(context('https://example.org' + outside)), []);
  assert.deepEqual((await localPaths(context(outside + 'を読んで'))).map(x=>x.path), [outside]);
  const side = sideContext({passage:outside, history:[{role:'user',text:'`' + file + '`'}], model:null});
  assert.deepEqual((await localPaths(side)).map(x=>x.path), [file]);
});

test('Claude grants the selected directory or a private copy of one file', async t => {
  const {dir, project, file} = await fixture(t);
  const cwd = await mkdtemp(join(dir, 'claude'));
  const directory = await prepareRequest('claude', context('「' + project + '」'), cwd);
  assert.equal(directory.args[directory.args.indexOf('--add-dir')+1], project);
  const single = await prepareRequest('claude', context('「' + file + '」'), cwd);
  assert.equal(single.args.includes('--add-dir'), false);
  assert.equal(await readFile(join(cwd,'local-0/settings.json'),'utf8'), '{"interval":17}');
  assert.equal(single.args[single.args.indexOf('--tools')+1], 'WebSearch,Read,Glob,Grep');
});

test('Codex, agy and Grok start the same scoped server, which can discover and read nested sources', async t => {
  const {dir, project, file, outside} = await fixture(t);
  for (const root of [project, file]) {
    const c = context('「' + root + '」');
    const grok = JSON.parse((await prepareRequest('grok', c, dir)).input).localReader;
    const codex = await prepareRequest('chatgpt', c, dir);
    assert.ok(codex.args.includes('mcp_servers.kankan_files.args=' + JSON.stringify(grok.args)));
    const cwd = await mkdtemp(join(dir, 'agy'));
    const agy = await prepareRequest('agy', c, cwd);
    const config = JSON.parse(await readFile(join(cwd, '.agents/mcp_config.json'), 'utf8'));
    assert.deepEqual(config.mcpServers.kankan_files.args, grok.args);
    const policy = JSON.parse(agy.args[agy.args.indexOf('--settings')+1]);
    assert.ok(policy.permissions.deny.includes('write_file(*)'));
    assert.ok(policy.permissions.deny.includes('command(*)'));
    assert.equal(policy.allowNonWorkspaceAccess,false);
    const client = new Client({name:'test', version:'1'});
    await client.connect(new StdioClientTransport(grok));
    try {
      const call = async (name, args) => {
        const result = await client.callTool({name,arguments:args});
        assert.ok(!result.isError, result.content[0]?.text);
        return JSON.parse(result.content[0].text);
      };
      assert.deepEqual((await client.listTools()).tools.map(tool=>tool.name).sort(), ['list_files','read_file','search_files']);
      if (root === project) {
        assert.deepEqual((await call('list_files',{path:root})).entries,['src/']);
        assert.deepEqual((await call('list_files',{path:root,glob:'*.json'})).entries,[file]);
        assert.ok((await call('search_files',{path:root,query:'interval'})).matches[0].includes(file));
        assert.deepEqual((await call('search_files',{path:root,query:'private'})).matches, []);
      } else {
        assert.ok((await client.callTool({name:'list_files',arguments:{path:project}})).isError);
      }
      assert.equal((await call('read_file',{path:file})).content,'{"interval":17}');
      for (const path of [outside, join(project,'src/link')]) {
        assert.ok((await client.callTool({name:'read_file',arguments:{path}})).isError);
      }
      const source = 'a' + '日本語'.repeat(8000);
      await writeFile(file, source);
      let offset = 0, readBack = '';
      do {
        const part = await call('read_file',{path:file, offset});
        readBack += part.content;
        offset = part.nextOffset;
      } while (offset !== null);
      assert.equal(readBack, source);
      await writeFile(file, '{"interval":17}');
    } finally { await client.close(); }
  }
});
