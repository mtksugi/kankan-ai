import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './http.js';
import { learn } from './memory.js';
import { providers } from './providers.js';

const port = Number(process.env.PORT || 4317);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT には 1 から 65535 の整数を指定してください。');
}
process.umask(0o077);
const dataDir = process.env.KANKAN_DATA_DIR || join(homedir(), 'Library', 'Application Support', 'KanKan AI');
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const app = createApp({ dbPath: join(dataDir, 'kankan.sqlite'), providers, learn });
app.server.once('error', (error) => {
  console.error(error.code === 'EADDRINUSE' ? `ポート ${port} は使用中です。別の PORT を指定してください。` : error.message);
  process.exitCode = 1;
  void app.close();
});
app.server.listen(port, '127.0.0.1', () => {
  console.log(`KanKan AI  http://127.0.0.1:${port}`);
});
let stopping = false;
function stop() {
  if (!stopping) {
    stopping = true;
    void app.close();
  }
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
