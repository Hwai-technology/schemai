import { LLMProviderType, PROVIDER_SECRET_KEYS } from './llmService';

export interface KeyCommandDeps {
  window: {
    showInputBox(options: {
      title: string;
      prompt: string;
      password: boolean;
      ignoreFocusOut: boolean;
    }): Thenable<string | undefined>;
    showInformationMessage(message: string): Thenable<unknown>;
  };
  secrets: {
    storeSecret(key: string, value: string): Promise<void>;
    deleteSecret(key: string): Promise<void>;
  };
}

const NAMES: Record<LLMProviderType, string> = {
  local: 'local model',
  deepseek: 'DeepSeek',
  openai: 'OpenAI',
  custom: 'custom endpoint'
};

const NO_KEY_NEEDED = 'SchemAI: The local model does not use an API key. Switch the AI provider first.';

/** Asks for the API key of the provider and keeps it in SecretStorage. Returns whether it was stored. */
export async function setLlmApiKey(provider: LLMProviderType, deps: KeyCommandDeps): Promise<boolean> {
  if (provider === 'local') {
    await deps.window.showInformationMessage(NO_KEY_NEEDED);
    return false;
  }
  const value = (
    await deps.window.showInputBox({
      title: `SchemAI: API key for ${NAMES[provider]}`,
      prompt: 'The key is stored encrypted in VS Code SecretStorage, never in your settings.',
      password: true,
      ignoreFocusOut: true
    })
  )?.trim();
  if (!value) {
    return false;
  }
  await deps.secrets.storeSecret(PROVIDER_SECRET_KEYS[provider], value);
  void deps.window.showInformationMessage(`SchemAI: API key for ${NAMES[provider]} saved.`);
  return true;
}

export async function removeLlmApiKey(provider: LLMProviderType, deps: KeyCommandDeps): Promise<void> {
  if (provider === 'local') {
    await deps.window.showInformationMessage(NO_KEY_NEEDED);
    return;
  }
  await deps.secrets.deleteSecret(PROVIDER_SECRET_KEYS[provider]);
  void deps.window.showInformationMessage(`SchemAI: API key for ${NAMES[provider]} removed.`);
}
