// Runs as a child process so a hung network call can be interrupted during SDK startup, too.
const emit = event => process.stdout.write(JSON.stringify(event) + '\n');

try {
  const { Agent, Cursor, emptyFs } = await import('@cursor/sdk');
  if (!process.env.CURSOR_API_KEY && (await Cursor.auth.status()).status !== 'logged-in') {
    throw new Error('Cursor SDK login required');
  }
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  const { localReader, ...message } = JSON.parse(input);
  const agent = await Agent.create({
    apiKey: process.env.CURSOR_API_KEY,
    model: {id: process.env.KANKAN_GROK_MODEL},
    tools: localReader ? ['webSearch', 'mcp'] : ['webSearch'],
    ...(localReader && {mcpServers: {kankan_files: localReader}}),
    local: {cwd: process.cwd(), settingSources: [], fs: emptyFs()}
  });
  try {
    const run = await agent.send(message, {
      onDelta: ({update}) => {
        if (update.type === 'text-delta') emit({delta: update.text});
      }
    });
    const result = await run.wait();
    if (result.status !== 'finished') throw new Error(result.error?.code + ' ' + result.error?.message);
    emit({final: result.result || ''});
  } finally {
    await agent[Symbol.asyncDispose]();
  }
} catch (error) {
  emit({failed: [error.status, error.code, error.message].filter(Boolean).join(' ')});
  process.exitCode = 1;
}
