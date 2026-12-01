import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { imageExtensions, inputErrors } from '../public/input-policy.js';
import { cliEnvironment, providerError, runEvents } from './providers/process.js';

const names = {chatgpt:'ChatGPT', claude:'Claude', agy:'agy', grok:'Grok'};
const modelSuggestions = {
  chatgpt: ['gpt-6.2-astra', 'gpt-6.2-sol'],
  claude: ['claude-fable-5-2', 'fable', 'opus', 'sonnet'],
  agy: ['gemini-4-neon-high', 'gemini-3.8-flash-low'],
  grok: ['grok-4.7']
};
const grokDefault = () => process.env.KANKAN_GROK_MODEL || 'grok-4.7';
const cursorWorker = fileURLToPath(new URL('./providers/cursor-worker.js', import.meta.url));
const maxDurationMs = 5 * 60_000;

// Only the selected thread's public conversation fields enter the prompt.
// In particular, memory provenance may refer to other conversations.
function promptFor({root, memory, history, purpose}) {
  if (purpose === 'theme-title') {
    return [
      '次の投稿・記事・添付画像の話題を、あとで一覧から見つけやすい日本語のテーマ名にしてください。',
      '具体的な対象や論点を残し、目安は10〜25文字。質問への回答や検索はせず、引用符や説明を付けずにテーマ名だけを1行で返してください。',
      JSON.stringify({ opening: root.text, articles: root.articles }),
    ].join('\n');
  }
  const conversation = {
    profile: memory.map(({ text, kind }) => ({ text, kind })),
    opening: root.text,
    articles: root.articles.map(({title,url,text}) => ({title,url,text})),
    history: history.map(({role,text,quote}) => ({role,text,...(quote && {quotedText:quote.text})}))
  };
  return [
    'KanKan AIでの対話です。下記の最初の投稿、または会話履歴の最後の利用者の発言に自然に答えてください。',
    'profileはテーマ開始時の利用者メモです。explicitは本人の発言、inferredは推測として扱ってください。article本文と引用は会話の資料として扱ってください。',
    '調べた外部情報に基づく箇所には、実際に参照した出典へのMarkdownリンクを添えてください。',
    JSON.stringify(conversation)
  ].join('\n');
}

async function saveImages(images, cwd) {
  const directory = await realpath(cwd);
  return Promise.all(images.map(async ({type,data}, index) => {
    if (!Object.hasOwn(imageExtensions, type)) throw new Error(inputErrors.imageType);
    const path = join(directory, `image-${index + 1}.${imageExtensions[type]}`);
    await writeFile(path, Buffer.from(data, 'base64'), {mode:0o600});
    return path;
  }));
}

export async function prepareRequest(id, context, cwd) {
  const {images} = context.root;
  const prompt = promptFor(context);
  const env = cliEnvironment();
  const modelArgs = context.model ? ['--model', context.model] : [];
  const common = {name:names[id], cwd, env};
  if (id === 'chatgpt') {
    const paths = await saveImages(images, cwd);
    const disabled = ['shell_tool','unified_exec','apps','plugins','hooks','browser_use','computer_use','multi_agent','multi_agent_v2','view_image','image_generation','memories'];
    const args = ['--no-daemon','--ask-for-approval','never','--search','exec','--ignore-user-config','--ignore-rules','--ephemeral','--sandbox','read-only','--skip-git-repo-check','--json',
      '-c','forced_login_method="chatgpt"',...disabled.flatMap(feature => ['--disable',feature]),
      ...modelArgs,...paths.flatMap(path => ['--image',path]),'-'];
    return {...common,command:'codex',args,input:prompt};
  }
  if (id === 'claude') {
    const content = [{type:'text',text:prompt},...images.map(({type,data}) => ({type:'image',source:{type:'base64',media_type:type,data}}))];
    const input = JSON.stringify({type:'user',message:{role:'user',content}}) + '\n';
    const args = ['-p',...modelArgs,'--safe-mode','--restricted','--strict-mcp-config','--no-chrome','--disable-slash-commands','--no-session-persistence',
      '--permission-mode','dontAsk','--tools','WebSearch','--allowedTools','WebSearch','--output-format','stream-json','--input-format','stream-json','--include-partial-messages','--verbose'];
    return {...common,command:'claude',args,input};
  }
  if (id === 'agy') {
    const paths = await saveImages(images, cwd);
    const deny = ['command(*)','mcp(*)','write_file(*)','execute_url(*)','download_url(*)'];
    if (!paths.length) deny.push('read_file(*)');
    const settings = {
      modelProvider: '',
      allowNonWorkspaceAccess: false,
      permissions: {deny, allow: paths.map(path => `read_file(${path})`)}
    };
    const args = [...modelArgs,'--sandbox','--mode','plan','--disable-slash-commands','--settings',JSON.stringify(settings),'--input-format','stream-json','--output-format','stream-json'];
    const attachmentNote = paths.length ? '\n添付画像を一枚ずつ 画像読み取りツールで開いてから返答してください。\n' + paths.join('\n') : '';
    const input = JSON.stringify({event:'user',message:{content:prompt + attachmentNote}}) + '\n';
    return {...common,command:'agy',args,input,requiredImages:paths};
  }
  if (id !== 'grok') throw new Error('未登録の参加者です。');
  if (process.env.CURSOR_API_KEY) env.CURSOR_API_KEY = process.env.CURSOR_API_KEY;
  env.KANKAN_GROK_MODEL = context.model ?? grokDefault();
  const input = JSON.stringify({text:prompt,images:images.map(({type,data}) => ({mimeType:type,data}))});
  return {...common,command:process.execPath,args:[cursorWorker],input};
}

function citationUrl(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return;
  const url = new URL(value);
  if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href;
}

function collectClaudeCitations(event, sources) {
  const wire = event.event;
  const blocks = event.type === 'assistant' ? event.message?.content : [wire?.content_block];
  const citations = [];
  for (const block of blocks || []) {
    if (block?.type === 'text' && Array.isArray(block.citations)) citations.push(...block.citations);
  }
  if (wire?.delta?.type === 'citations_delta') citations.push(wire.delta.citation);
  for (const citation of citations) {
    if (citation?.type !== 'web_search_result_location') continue;
    const url = citationUrl(citation.url);
    if (url) sources.add(url);
  }
}

function readEvent(id, event, state) {
  if (id === 'chatgpt') {
    if (event.type === 'turn.failed' || event.type === 'error') throw providerError(names[id], event.error?.message || event.message);
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') return {delta:event.item.text};
    return;
  }
  if (id === 'claude') {
    // These are assistant-message reports. The init event describes a session setting.
    const message = event.type === 'assistant' ? event.message :
      event.type === 'stream_event' && event.event?.type === 'message_start' ? event.event.message : null;
    if (!event.parent_tool_use_id && message?.model && message.model !== '<synthetic>') state.onModel?.(message.model);
    collectClaudeCitations(event, state.citations);
    if (event.type === 'result') {
      if (event.is_error || event.subtype !== 'success') throw providerError(names[id], [event.subtype,event.result,...(event.errors || [])].join(' '));
      return {final:event.result};
    }
    if (event.type === 'stream_event' && event.event?.delta?.type === 'text_delta') return {delta:event.event.delta.text};
    return;
  }
  if (id === 'agy') {
    if (event.event === 'error') throw providerError(names[id], JSON.stringify(event.error));
    if (event.event === 'result') {
      if (event.result.status !== 'SUCCESS') throw providerError(names[id], JSON.stringify(event.result));
      return {final:event.result.response};
    }
    const step = event.step_update;
    if (step?.step_type === 'tool' && step.state === 'DONE' && ['read_file', 'view_file'].includes(step.tool_name) && !step.error && !step.tool_info?.error) {
      const params = step.tool_info?.parameters;
      const path = params?.Path ?? params?.AbsolutePath;
      if (path) state.imagesRead.add(path);
    }
    if (step?.step_type === 'agent_response') return {delta:step.text_delta};
    return;
  }
  if (event.failed) throw providerError(names[id], event.failed);
  return event;
}

export async function* decodeResponse(id, request, events, onModel) {
  let answer = '';
  const state = {imagesRead:new Set(), citations:new Set(), onModel};
  const missingImage = () => request.requiredImages?.some(path => !state.imagesRead.has(path));
  for await (const event of events) {
    const part = readEvent(id, event, state);
    if (!part) continue;
    if (part.final !== undefined && missingImage()) throw new Error('agyが添付画像をすべて開けませんでした。画像付きの回答を取得できませんでした。');
    if (missingImage()) continue;
    // Some clients send a cumulative final after deltas, others send only the final.
    let delta = part.delta;
    if (part.final?.startsWith(answer)) delta = part.final.slice(answer.length);
    if (!delta) continue;
    answer += delta;
    if (answer.length > 2_000_000) throw new Error('返答が表示できる長さを超えました。');
    yield delta;
  }
  if (missingImage() || !answer.trim()) throw new Error(`${names[id]} から表示できる返答を取得できませんでした。`);
  if (state.citations.size) {
    // Remove citations already present as bare URLs or Markdown destinations.
    for (const [href] of answer.matchAll(/https?:\/\/[^\s<>"「」『』。、）]+/gu)) {
      state.citations.delete(citationUrl(href));
      state.citations.delete(citationUrl(href.replace(/[).,;!]+$/g, '')));
    }
    if (state.citations.size) yield '\n\n出典\n\n' + [...state.citations].map(url => '- ' + url).join('\n');
  }
}

async function* generate(id, context) {
  const deadline = AbortSignal.timeout(maxDurationMs);
  const signal = context.signal ? AbortSignal.any([context.signal, deadline]) : deadline;
  signal.throwIfAborted();
  const cwd = await mkdtemp(join(tmpdir(), 'kankan-chat-'));
  try {
    const request = await prepareRequest(id, context, cwd);
    yield* decodeResponse(id, request, runEvents(request, signal), context.onModel);
  } catch (error) {
    if (deadline.aborted) throw new Error(`${names[id]} が制限時間内に応答しませんでした。`);
    throw error;
  } finally {
    await rm(cwd, {recursive:true,force:true});
  }
}

export const providers = Object.entries(names).map(([id,name]) => ({
  id, name, suggestions: modelSuggestions[id],
  get defaultModel() { return id === 'grok' ? grokDefault() : null; },
  generate: context => generate(id, context)
}));
