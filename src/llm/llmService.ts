import type * as vscode from 'vscode';
import { ChatRequest, LLMFailure, LLMRequestError, postChat } from './chatClient';
import { buildExplanationMessages, ruleVerdict } from './explanationMessages';
import { EXPLANATION_SCHEMA, formatExplanation, LicenseExplanation, parseExplanation } from './explanationParser';
import { getFixedLicenseSummary } from './fixedSummaries';

function getVscode(): typeof vscode | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('vscode') as typeof vscode;
  } catch {
    return undefined;
  }
}

export type LLMProviderType = 'local' | 'deepseek' | 'openai' | 'custom';

export interface LLMConfig {
  readonly provider: LLMProviderType;
  readonly endpoint: string;
  readonly model: string;
  readonly locale: string;
}

export interface ExplanationResult {
  readonly text: string;
  readonly provider: string;
  readonly model: string;
  readonly isFallback: boolean;
  readonly timestamp: number;
  /** Why the AI explanation is missing, when `isFallback` is true. */
  readonly failure?: LLMFailure;
  /** The model reached a different verdict than SchemAI's rules. */
  readonly contradictsRules?: boolean;
}

export interface SecretReader {
  getSecret?(key: string): Promise<string | undefined>;
  get?(key: string): Promise<string | undefined>;
}

export interface LLMServiceOptions {
  readonly config?: () => LLMConfig;
  readonly post?: (request: ChatRequest) => Promise<string>;
}

/** One SecretStorage entry per provider, so a key is never sent to a different company. */
export const PROVIDER_SECRET_KEYS = {
  deepseek: 'schemaAI.deepseekApiKey',
  openai: 'schemaAI.llmApiKey',
  custom: 'schemaAI.customLlmApiKey'
} as const;

/** Official providers always use their own address, whatever `llmEndpoint` says. */
export const OFFICIAL_PROVIDERS = {
  deepseek: { endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-flash' },
  openai: { endpoint: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o-mini' }
} as const;

const PROVIDER_NAMES: Record<LLMProviderType, string> = {
  local: 'Local LLM',
  deepseek: 'DeepSeek',
  openai: 'OpenAI Cloud API',
  custom: 'Custom LLM API'
};

const DEFAULT_LOCAL_MODEL = 'llama3';
const CLOUD_TIMEOUT_MS = 20_000;
const LOCAL_TIMEOUT_MS = 60_000;

const FAILURE_TEXT: Record<LLMFailure, { en: string; es: string }> = {
  'no-key': {
    en: 'There is no API key for this provider. Run "SchemAI: Set AI API Key".',
    es: 'No hay clave API para este proveedor. Ejecuta "SchemAI: Set AI API Key".'
  },
  'invalid-input': { en: 'There is no detected license to explain.', es: 'No hay ninguna licencia detectada que explicar.' },
  'insecure-endpoint': {
    en: 'The custom endpoint must use HTTPS to send an API key.',
    es: 'El servidor personalizado debe usar HTTPS para enviar una clave API.'
  },
  'bad-request': {
    en: 'The AI service rejected the request. Check the model name and the endpoint.',
    es: 'El servicio de IA ha rechazado la petición. Revisa el modelo y la dirección.'
  },
  auth: { en: 'The AI service rejected the API key.', es: 'El servicio de IA ha rechazado la clave API.' },
  balance: { en: 'The account of the AI service has no balance left.', es: 'La cuenta del servicio de IA no tiene saldo.' },
  'rate-limit': {
    en: 'Too many requests to the AI service. Try again in a minute.',
    es: 'Demasiadas peticiones al servicio de IA. Inténtalo en un minuto.'
  },
  server: { en: 'The AI service has a temporary problem.', es: 'El servicio de IA tiene un problema temporal.' },
  timeout: { en: 'The AI service took too long to answer.', es: 'El servicio de IA ha tardado demasiado en responder.' },
  network: { en: 'The AI service could not be reached.', es: 'No se ha podido conectar con el servicio de IA.' },
  empty: { en: 'The AI service returned an empty answer.', es: 'El servicio de IA ha devuelto una respuesta vacía.' },
  truncated: { en: 'The answer of the AI service was cut off.', es: 'La respuesta del servicio de IA ha llegado cortada.' },
  'invalid-format': {
    en: 'The answer of the AI service was not valid.',
    es: 'La respuesta del servicio de IA no era válida.'
  }
};

const FALLBACK_INTRO = {
  en: 'Showing SchemAI\'s fixed summary instead:',
  es: 'Se muestra el resumen fijo de SchemAI (en inglés):'
};

const CONTRADICTION = {
  en: '⚠️ The AI verdict does not match SchemAI\'s rules. Review this case manually.',
  es: '⚠️ El veredicto de la IA no coincide con las reglas de SchemAI. Revisa este caso a mano.'
};

/** How each provider is asked for JSON. The answer is validated in all cases. */
export function responseFormat(provider: LLMProviderType): Record<string, unknown> {
  switch (provider) {
    case 'local':
      // Small models translate keys or leave them out with plain JSON mode.
      return {
        response_format: {
          type: 'json_schema',
          json_schema: { name: 'license_explanation', strict: true, schema: EXPLANATION_SCHEMA }
        }
      };
    case 'custom':
      return {}; // it may not know this parameter
    default:
      return { response_format: { type: 'json_object' } };
  }
}

/** Answers that may be right if asked again. The rest would fail the same way. */
const WORTH_RETRYING: readonly LLMFailure[] = ['empty', 'invalid-format'];

/**
 * Explains license risks with an external AI service (DeepSeek, OpenAI, a custom
 * server) or a local one (Ollama, LM Studio). The answer is validated before it is
 * shown, and a fixed summary is used whenever the service cannot help.
 */
export class LLMService {
  private readonly post: (request: ChatRequest) => Promise<string>;

  public constructor(
    private readonly secrets?: SecretReader,
    private readonly options: LLMServiceOptions = {}
  ) {
    this.post = options.post ?? postChat;
  }

  public async explainRisk(
    snippet: string,
    detectedLicense: string,
    projectLicense = 'MIT'
  ): Promise<ExplanationResult> {
    const config = this.readConfig();
    const locale = config.locale === 'auto' ? (getVscode()?.env?.language ?? 'en') : config.locale;
    const language = locale.toLowerCase().startsWith('es') ? 'es' : 'en';
    const model = this.modelOf(config);
    const base = { provider: PROVIDER_NAMES[config.provider] ?? config.provider, model };

    try {
      if (detectedLicense.trim().length === 0) {
        throw new LLMRequestError('invalid-input');
      }
      const messages = buildExplanationMessages({ snippet, detectedLicense, projectLicense, locale });
      const explanation = await this.ask(await this.buildRequest(config, model, messages));
      const verdict = ruleVerdict(detectedLicense, projectLicense);
      const contradictsRules = explanation.compatibility !== verdict;
      // The verdict shown is always the one of the rules; the model only explains it.
      const text = formatExplanation({ ...explanation, compatibility: verdict }, language);
      return {
        ...base,
        text: contradictsRules ? `${CONTRADICTION[language]}\n\n${text}` : text,
        isFallback: false,
        contradictsRules,
        timestamp: Date.now()
      };
    } catch (error) {
      const failure: LLMFailure = error instanceof LLMRequestError ? error.kind : 'network';
      return {
        ...base,
        text: `${FAILURE_TEXT[failure][language]} ${FALLBACK_INTRO[language]}\n\n${getFixedLicenseSummary(detectedLicense)}`,
        isFallback: true,
        failure,
        timestamp: Date.now()
      };
    }
  }

  public readConfig(): LLMConfig {
    if (this.options.config) {
      return this.options.config();
    }
    const cfg = getVscode()?.workspace?.getConfiguration?.('schemaAI');
    const localEndpoint = 'http://localhost:11434/v1/chat/completions';
    return {
      provider: cfg?.get<LLMProviderType>('llmProvider', 'local') ?? 'local',
      endpoint: cfg?.get<string>('llmEndpoint', localEndpoint) ?? localEndpoint,
      model: cfg?.get<string>('llmModel', DEFAULT_LOCAL_MODEL) ?? DEFAULT_LOCAL_MODEL,
      locale: cfg?.get<string>('llmLocale', 'auto') ?? 'auto'
    };
  }

  /** Whether the selected provider still needs an API key to work. */
  public async needsApiKey(provider: LLMProviderType): Promise<boolean> {
    return (provider === 'deepseek' || provider === 'openai') && !(await this.readKey(provider));
  }

  private async ask(request: ChatRequest): Promise<LicenseExplanation> {
    for (let attempt = 1; ; attempt++) {
      try {
        const explanation = parseExplanation(await this.post(request));
        if (!explanation) {
          throw new LLMRequestError('invalid-format');
        }
        return explanation;
      } catch (error) {
        const retry = error instanceof LLMRequestError && WORTH_RETRYING.includes(error.kind);
        if (!retry || attempt === 2) {
          throw error;
        }
      }
    }
  }

  private async buildRequest(
    config: LLMConfig,
    model: string,
    messages: ReturnType<typeof buildExplanationMessages>
  ): Promise<ChatRequest> {
    if (await this.needsApiKey(config.provider)) {
      throw new LLMRequestError('no-key');
    }
    const official = config.provider === 'deepseek' || config.provider === 'openai'
      ? OFFICIAL_PROVIDERS[config.provider]
      : undefined;
    return {
      url: official?.endpoint ?? config.endpoint,
      apiKey: await this.readKey(config.provider),
      timeoutMs: config.provider === 'local' ? LOCAL_TIMEOUT_MS : CLOUD_TIMEOUT_MS,
      body: {
        model,
        messages,
        temperature: 0.2,
        max_tokens: 1000,
        stream: false,
        ...responseFormat(config.provider),
        ...(config.provider === 'deepseek' ? { thinking: { type: 'disabled' } } : {})
      }
    };
  }

  private modelOf(config: LLMConfig): string {
    const official = config.provider === 'deepseek' || config.provider === 'openai';
    if (official && (!config.model || config.model === DEFAULT_LOCAL_MODEL)) {
      return OFFICIAL_PROVIDERS[config.provider as keyof typeof OFFICIAL_PROVIDERS].model;
    }
    return config.model || DEFAULT_LOCAL_MODEL;
  }

  private async readKey(provider: LLMProviderType): Promise<string | undefined> {
    if (provider === 'local') {
      return undefined;
    }
    const read = this.secrets?.getSecret ?? this.secrets?.get;
    return (await read?.call(this.secrets, PROVIDER_SECRET_KEYS[provider])) || undefined;
  }
}
