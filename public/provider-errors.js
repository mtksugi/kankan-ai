// Existing conversations store the error message without a separate error code.
export function authMessage(name) {
  return `${name} の認証を確認してください。接続方法は docs/providers.md にあります。`;
}

export function needsClaudeLogin(thread) {
  return thread.participantId === 'claude' && thread.status === 'error' && thread.error === authMessage('Claude');
}
