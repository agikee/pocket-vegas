// The API uses this public configuration to name the processor in its notice.
// Only the room process needs the corresponding credential.
export function selectModelProvider(id = process.env.PV_MODEL_PROVIDER ?? 'openai') {
  switch (id) {
    case 'openai':
      return Object.freeze({
        id, name: 'OpenAI', keyEnv: 'PV_OPENAI_API_KEY', model: 'gpt-6.1-terra',
        consentVersion: 'openai-decisions-2', termsVersion: 'terms-2', privacyVersion: 'privacy-4',
      });
    case 'anthropic':
      return Object.freeze({
        id, name: 'Anthropic', keyEnv: 'PV_ANTHROPIC_API_KEY', model: 'claude-haiku-5-5',
        consentVersion: 'anthropic-decisions-1', termsVersion: 'terms-2-anthropic', privacyVersion: 'privacy-4-anthropic',
      });
    default:
      throw Error('PV_MODEL_PROVIDER must be openai or anthropic');
  }
}

export const modelProvider = selectModelProvider();
