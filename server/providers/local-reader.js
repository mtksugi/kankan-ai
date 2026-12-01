// Private stdio server. The parent supplies the user-selected roots for this turn.
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const roots = JSON.parse(process.argv[2]);
const server = new McpServer({ name: 'kankan-files', version: '1.0.0' });
const text = value => ({ content: [{ type: 'text', text: value }] });
const pathParam = z.string().describe('Absolute path within the supplied local files or directories');
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

async function checkedPath(input) {
  const allowed = path => roots.some(root => {
    const child = relative(root.path, path);
    return !child || (root.directory && child !== '..' && !child.startsWith('../') && !isAbsolute(child));
  });
  if (!isAbsolute(input) || !allowed(resolve(input))) throw new Error('指定した範囲の外です。');
  const path = await realpath(input);
  if (!allowed(path)) throw new Error('指定した範囲の外です。');
  const info = await stat(path);
  if (!info.isFile() && !(info.isDirectory() && roots.some(root => root.directory && (path === root.path || path.startsWith(root.path + '/'))))) {
    throw new Error('通常のファイルまたは指定フォルダを選んでください。');
  }
  return path;
}

// The Cursor dependency supplies ripgrep. Its argument array never invokes a shell.
function ripgrep() {
  try { return createRequire(import.meta.url).resolve('@cursor/sdk-' + process.platform + '-' + process.arch + '/bin/rg'); }
  catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return 'rg';
  }
}
async function scan(args, path, offset, limit) {
  const child = spawn(ripgrep(), ['--no-config', '--no-follow', '--no-ignore', '--hidden', '--glob', '!.git', ...args, '--', path],
    { stdio: ['ignore', 'pipe', 'ignore'] });
  let spawnError;
  child.once('error', error => { spawnError = error; });
  const complete = new Promise(accept => child.once('close', accept));
  const rows = [];
  let index = 0;
  try {
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      if (index++ < offset) continue;
      rows.push(line);
      if (rows.length > limit) break;
    }
  } finally { if (rows.length > limit) child.kill(); }
  const code = await complete;
  if (spawnError) throw new Error('検索に必要な ripgrep を起動できませんでした。');
  if (!rows.length && code !== 1 && code !== 0) throw new Error('検索対象を読み取れませんでした。');
  return { entries: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
}
const offsetParam = z.number().int().nonnegative().default(0);

server.registerTool('list_files', {
  description: 'List direct children of a directory, or recursively find filenames with a glob such as *.ts.',
  inputSchema: { path: pathParam, glob: z.string().min(1).max(512).optional(), offset: offsetParam }, annotations
}, async ({ path, glob, offset }) => {
  const target = await checkedPath(path);
  if (glob) return text(JSON.stringify(await scan(['--files', '--sort', 'path', '--glob', glob], target, offset, 200)));
  const entries = await readdir(target, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return text(JSON.stringify({ entries: entries.slice(offset, offset + 200).map(e => e.name + (e.isDirectory() ? '/' : '')),
    nextOffset: offset + 200 < entries.length ? offset + 200 : null }));
});

server.registerTool('search_files', {
  description: 'Recursively search file contents for literal text. Returns matching path, line number and text.',
  inputSchema: { path: pathParam, query: z.string().min(1).max(2048), offset: offsetParam }, annotations
}, async ({ path, query, offset }) => {
  const target = await checkedPath(path);
  const result = await scan(['--sort', 'path', '--fixed-strings', '--line-number', '--with-filename',
    '--max-columns', '500', '--max-columns-preview', '-e', query], target, offset, 100);
  return text(JSON.stringify({ matches: result.entries, nextOffset: result.nextOffset }));
});

server.registerTool('read_file', {
  description: 'Read a local UTF-8 text file. Continue a large file using the returned byte offset.',
  inputSchema: { path: pathParam, offset: offsetParam }, annotations
}, async ({ path, offset }) => {
  const file = await open(await checkedPath(path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error('通常のファイルを指定してください。');
    const buffer = Buffer.alloc(32 * 1024 + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    let end = Math.min(bytesRead, buffer.length - 1);
    while (end > 0 && end < bytesRead && (buffer[end] & 0xc0) === 0x80) end--;
    const chunk = buffer.subarray(0, end);
    if (chunk.includes(0) || (bytesRead && !end)) throw new Error('UTF-8 テキストとして読み取れません。');
    const content = new TextDecoder('utf-8', { fatal: true }).decode(chunk);
    return text(JSON.stringify({ content, nextOffset: end < bytesRead ? offset + end : null }));
  } finally { await file.close(); }
});

await server.connect(new StdioServerTransport());
