import { constants } from 'node:fs';
import { copyFile, mkdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

// A bare path consumes the rest of its line. Cutting it at a space or parenthesis
// could grant a different, shorter directory when the intended filename is missing.
const mentions = /"(~?\/[^"\n]+)"|'(~?\/[^'\n]+)'|`(~?\/[^`\n]+)`|「(~?\/[^」\n]+)」|『(~?\/[^』\n]+)』|(?:^|[\s(（：])(?<bare>~?\/[^\r\n]+)/gmu;

async function resolveMention(name) {
  const path = name.startsWith('~/') ? join(homedir(), name.slice(2)) : name;
  try {
    const canonical = await realpath(path);
    const info = await stat(canonical);
    if (canonical !== '/' && (info.isFile() || info.isDirectory())) return { name, path: canonical, directory: info.isDirectory() };
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ENAMETOOLONG', 'ELOOP', 'ERR_INVALID_ARG_VALUE'].includes(error.code)) throw error;
  }
}

export async function captureLocalFiles(text) {
  const found = new Map();
  for (const match of text.matchAll(mentions)) {
    const name = match.groups.bare?.trimEnd() ?? match.slice(1).find(Boolean);
    if (name.startsWith('//') || name === '/' || found.has(name)) continue;
    let location = await resolveMention(name);
    if (!location && match.groups.bare) {
      // Prefer the full filename before trying a common Japanese request suffix.
      const bare = name.replace(/\s*(?:を(?:読んで|開いて|見て|調べて|検索して)|について(?:調べて|教えて))(?:ください)?[。！？!?]?$/u, '');
      if (bare !== name && bare !== '/') location = await resolveMention(bare);
    }
    if (location) found.set(location.name, location);
  }
  return [...found.values()];
}

// Paths and their types were captured when the user submitted the message.
// Ignore moved, replaced or missing targets until the user grants them again.
export async function availableLocalFiles(grants = []) {
  const available = [];
  for (const grant of grants) {
    const current = await resolveMention(grant.path);
    if (current?.path === grant.path && current.directory === grant.directory) available.push(grant);
  }
  return available;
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
