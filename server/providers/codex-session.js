import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { providerError, runEvents } from './process.js';

const line = value => JSON.stringify(value) + '\n';
const rpc = (id, method, params) => line({id, method, params});
const clientInfo = {name:'kankan_ai', title:'KanKan AI', version:'0.1.0'};
const protocolError = () => new Error('ChatGPT から会話の実行情報を取得できませんでした。');

const initialize = rpc(1,'initialize',{clientInfo, capabilities:{experimentalApi:true}});

// The full user configuration is consulted only for their selected model and credential
// backend. No prompt, attachment, thread or model turn is sent to this process.
async function readDefaults(common, signal) {
  const lookup = {...common, command:'codex', input:initialize, nextInput(event) {
    if (event.id === 1 && event.result) return line({method:'initialized'}) + rpc(2,'config/read',{cwd:common.cwd});
  }};
  for await (const event of runEvents(lookup, signal)) {
    if (event.error) throw providerError('ChatGPT',event.error.message);
    if (event.id === 2) {
      if (!event.result?.config) throw protocolError();
      const {model, cli_auth_credentials_store:store} = event.result.config;
      return {model, store};
    }
  }
  throw protocolError();
}

// App Server lacks exec's --ignore-user-config/--ignore-rules flags. Hide those
// inputs from this Mac child and its descendants, preserving the original Codex
// home, Keychain identity, credential refresh lock and managed configuration.
async function userConfigMask(codexHome) {
  const inputs = ['config.toml', 'AGENTS.md', 'AGENTS.override.md', 'rules', 'skills'].map(name => join(codexHome,name));
  const paths = new Set(inputs);
  for (const path of inputs) {
    try { paths.add(await realpath(path)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const args = [];
  const filters = [];
  for (const path of paths) {
    const key = 'USER_INPUT_' + filters.length;
    args.push('-D',key + '=' + path);
    filters.push('(subpath (param "' + key + '"))');
  }
  return [...args,'-p','(version 1)(allow default)(deny file-read* (with errno 2) ' + filters.join(' ') + ')'];
}

export function codexSessionRequest(common, controls, prompt, images, reader) {
  const input = [{type:'text', text:prompt, text_elements:[]}, ...images.map(path => ({type:'localImage', path}))];
  const env = {...common.env};
  if (process.env.CODEX_HOME) env.CODEX_HOME = resolve(process.env.CODEX_HOME);
  return {...common, env, appServer:true, command:'codex',
    args:['--no-daemon', ...controls, '--enable','skip_host_skill_discovery',
      '--disable','skill_search','--disable','skill_mcp_dependency_install','--disable','code_mode',
      '-c','notify=[]','-c','project_doc_max_bytes=0','-c','web_search="live"',
      'app-server','--listen','stdio://'],
    input:initialize,
    nextInput(event) {
      if (event.method && event.id != null) {
        return line({id:event.id,error:{code:-32601,message:'Unsupported client request'}});
      }
      if (event.error) return;
      if (event.id === 1 && event.result) return line({method:'initialized'}) + rpc(2,'config/read',{cwd:common.cwd});
      if (event.id === 2) {
        if (!event.result?.config) throw protocolError();
        const inherited = Object.keys(event.result.config.mcp_servers || {});
        const servers = Object.fromEntries(inherited.map(name => [name,{enabled:false}]));
        if (reader) {
          const name = Object.hasOwn(servers,'kankan_files') ? 'kankan_files_' + randomUUID().replaceAll('-','') : 'kankan_files';
          servers[name] = reader;
        }
        const config = {mcp_servers:servers};
        return rpc(3,'thread/start',{cwd:common.cwd, ephemeral:true,
          approvalPolicy:'never', sandbox:'read-only', modelProvider:'openai', selectedCapabilityRoots:[], environments:[], config});
      }
      if (event.id === 3) {
        const threadId = event.result?.thread?.id;
        if (!threadId) throw protocolError();
        return rpc(4,'turn/start',{threadId, input});
      }
    }
  };
}

export async function* codexSessionEvents(request, signal) {
  const {model, store} = await readDefaults(request, signal);
  const root = request.env.CODEX_HOME || join(request.env.HOME || homedir(),'.codex');
  const args = [...await userConfigMask(root), 'codex'];
  if (model) args.push('-c','model=' + JSON.stringify(model));
  if (store) args.push('-c','cli_auth_credentials_store=' + JSON.stringify(store));
  yield* runEvents({...request, command:'/usr/bin/sandbox-exec', args:[...args, ...request.args]}, signal);
}

function turnError(details) {
  const code = typeof details?.codexErrorInfo === 'string' ? details.codexErrorInfo.replace(/([a-z])([A-Z])/gu,'$1 $2') :
    JSON.stringify(details?.codexErrorInfo);
  return providerError('ChatGPT',code + ' ' + (details?.message || ''));
}

export async function* decodeCodexSession(events, onModel) {
  let threadId, turnId;
  let buffered = [];
  let bufferedBytes = 0;
  const items = new Map();
  const commentary = new Set();
  let length = 0;
  let hasText = false;
  function deltaFor(id, value, complete) {
    if (!id || typeof value !== 'string') throw protocolError();
    const previous = items.get(id) || '';
    if (complete && !value.startsWith(previous)) throw protocolError();
    const delta = complete ? value.slice(previous.length) : value;
    length += delta.length;
    if (length > 2_000_000) throw new Error('返答が表示できる長さを超えました。');
    items.set(id, previous + delta);
    hasText ||= Boolean(delta.trim());
    return delta;
  }
  for await (const event of events) {
    if (event.method && event.id != null) continue; // Server-initiated RPC, not a response.
    if (event.id != null) {
      if (event.error) throw providerError('ChatGPT', event.error.message);
      if (event.id === 3) {
        threadId = event.result?.thread?.id;
        if (!threadId) throw protocolError();
        if (event.result.model) onModel?.(event.result.model, 'session');
      }
      if (event.id !== 4) continue;
      turnId = event.result?.turn?.id;
      if (!turnId || !threadId) throw protocolError();
    } else {
      if (!threadId || event.params?.threadId !== threadId) continue;
      // Notifications can arrive before the turn/start acknowledgment. Only use
      // those whose turn ID matches the eventual response to our request.
      buffered.push(event);
      if (!turnId) {
        bufferedBytes += JSON.stringify(event).length;
        if (bufferedBytes > 4_000_000 || buffered.length > 1024) throw protocolError();
        continue;
      }
    }
    for (const {method,params} of buffered) {
      if ((params.turnId ?? params.turn?.id) !== turnId) continue;
      if (method === 'model/rerouted' && params.toModel) onModel?.(params.toModel, 'rerouted');
      if (method === 'error' && !params.willRetry) throw turnError(params.error);
      if (method === 'item/started' && params.item?.phase === 'commentary') commentary.add(params.item.id);
      if (method === 'item/agentMessage/delta' && !commentary.has(params.itemId)) {
        const delta = deltaFor(params.itemId, params.delta, false);
        if (delta) yield delta;
      }
      if (method === 'item/completed' && params.item?.type === 'agentMessage' && params.item.phase !== 'commentary' && !commentary.has(params.item.id)) {
        const delta = deltaFor(params.item.id, params.item.text, true);
        if (delta) yield delta;
      }
      if (method === 'turn/completed') {
        if (params.turn.status !== 'completed') throw turnError(params.turn.error);
        for (const item of params.turn.items || []) {
          if (item.type !== 'agentMessage' || item.phase === 'commentary' || commentary.has(item.id)) continue;
          const delta = deltaFor(item.id, item.text, true);
          if (delta) yield delta;
        }
        if (!hasText) throw new Error('ChatGPT から表示できる返答を取得できませんでした。');
        return;
      }
    }
    buffered = [];
  }
  throw protocolError();
}
