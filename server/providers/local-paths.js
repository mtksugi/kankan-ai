import { constants } from 'node:fs';
import { copyFile, mkdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { replyParts } from '../../public/quotes.js';

// Explicit delimiters also work mid-sentence, e.g. 「/my files」を見て。
const mentions = /"(~?\/[^"\n]+)"|'(~?\/[^'\n]+)'|`(~?\/[^`\n]+)`|「(~?\/[^」\n]+)」|『(~?\/[^』\n]+)』|(?:^|[\s(（：])(~?\/[^\s"'`「」『』（）()<>、。！？]+)/gu;

async function resolveMention(name) {
  const path = name.startsWith('~/') ? join(homedir(), name.slice(2)) : name;
  try {
    const canonical = await realpath(path);
    const info = await stat(canonical);
    if (info.isFile() || info.isDirectory()) return { name, path: canonical, directory: info.isDirectory() };
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ENAMETOOLONG', 'ELOOP'].includes(error.code)) throw error;
  }
}

export async function localPaths({ root, history, purpose }) {
  if (purpose && purpose !== 'side-chat') return [];
  const texts = history.filter(message => message.role === 'user')
    .flatMap(message => replyParts(message.text, message.quotes ?? []).filter(part => !part.quote).map(part => part.text));
  if (purpose !== 'side-chat') texts.unshift(root.text);
  const found = new Map();
  for (const text of texts) {
    for (const match of text.matchAll(mentions)) {
      const name = match.slice(1).find(Boolean);
      if (name.startsWith('//') || name === '/' || found.has(name)) continue;
      let location = await resolveMention(name);
      if (!location && match[6]) {
        // Prefer the full filename before trying a common Japanese request suffix.
        const bare = name.replace(/(?:を(?:読ん|開い|見|調べ|検索し)|について(?:調べ|教え))[^/]*$/u, '');
        if (bare !== name && bare !== '/') location = await resolveMention(bare);
      }
      if (location) found.set(location.name, location);
    }
  }
  return [...found.values()];
}

// A directory grant for a single file would also expose its siblings.
export async function claudePaths(roots, cwd) {
  return Promise.all(roots.map(async (root, index) => {
    if (root.directory) return root;
    const dir = join(await realpath(cwd), 'local-' + index);
    await mkdir(dir, { mode: 0o700 });
    const path = join(dir, basename(root.path));
    await copyFile(root.path, path, constants.COPYFILE_FICLONE);
    return { ...root, path };
  }));
}
