// Levels exposed by the participant's CLI or SDK. Custom model IDs are checked by the provider.
const standard = ['low', 'medium', 'high'];
const extra = [...standard, 'xhigh'];
const claude = [...extra, 'max'];
const codex = [...claude, 'ultra'];

export function effortLevels(provider, model) {
  if (provider === 'chatgpt') return codex;
  if (provider === 'claude') {
    if (/^claude-(?:opus|sonnet)-4-6(?:-|$)/.test(model ?? '')) return [...standard, 'max'];
    return claude;
  }
  if (provider === 'grok') return extra;
  if (provider !== 'agy') return [];
  if (model?.startsWith('gemini-pro-orchestrator')) return [];
  if (/^claude-(?:opus|sonnet)-5-5(?:-|$)/.test(model ?? '')) return standard;
  if (model && /^gemini-(?:4-(?:carbon|argon)|3\..*-flash)(?:-|$)/.test(model)) return standard;
  return extra;
}

// agy rejects conflicting --model and --effort values. Keep the concrete variant in the answer record.
export function requestedModel(provider, model, effort) {
  if (provider === 'agy' && /^(?:gemini-|claude-(?:opus|sonnet)-)/.test(model ?? '') && effort) {
    return model.replace(/-(low|medium|high|xhigh|max)$/, '-' + effort);
  }
  return model;
}
