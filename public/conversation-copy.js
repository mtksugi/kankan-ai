import { messageBodyText } from './quotes.js';
import { articleUrls } from './view.js';

export function conversationText(root, messages, participantName) {
  const linked = new Set(articleUrls(root.text));
  const attachments = [
    ...(root.articles || []).filter(article => !linked.has(article.url)).map(article => '記事：' + article.url),
    ...(root.images || []).map(image => '画像：' + image.name),
  ];
  const opening = [root.text, attachments.join('\n')].filter(Boolean).join('\n\n');
  const turns = ['【自分】\n' + opening];
  for (const message of messages) {
    const body = messageBodyText(message);
    if (!body) continue;
    const speaker = message.role === 'user' ? '自分' : participantName;
    turns.push(`【${speaker}】\n${body}`);
  }
  return turns.join('\n\n');
}
