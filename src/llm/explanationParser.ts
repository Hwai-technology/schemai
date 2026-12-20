import type { Verdict } from './explanationMessages';

export interface LicenseExplanation {
  compatibility: Verdict;
  summary: string;
  obligations: string[];
  actions: string[];
}

const VERDICTS: readonly string[] = ['compatible', 'incompatible', 'review'];

const TEXT_LIST = { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 4 };

/** The agreed structure as a JSON Schema, for servers that can enforce it. */
export const EXPLANATION_SCHEMA = {
  type: 'object',
  properties: {
    compatibility: { type: 'string', enum: VERDICTS },
    summary: { type: 'string' },
    obligations: TEXT_LIST,
    actions: TEXT_LIST
  },
  required: ['compatibility', 'summary', 'obligations', 'actions'],
  additionalProperties: false
};

const LABELS = {
  en: {
    verdict: 'Compatibility', obligations: 'Obligations', actions: 'What to do',
    compatible: 'Compatible', incompatible: 'Not compatible', review: 'Needs manual review'
  },
  es: {
    verdict: 'Compatibilidad', obligations: 'Obligaciones', actions: 'Qué hacer',
    compatible: 'Compatible', incompatible: 'No compatible', review: 'Requiere revisión manual'
  }
} as const;

const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

/** Returns the explanation, or `undefined` if the text does not have the agreed structure. */
export function parseExplanation(text: string): LicenseExplanation | undefined {
  let data: Partial<Record<keyof LicenseExplanation, unknown>> | null;
  try {
    data = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    return undefined;
  }
  if (typeof data !== 'object' || data === null) {
    return undefined;
  }

  const { compatibility, summary, obligations, actions } = data;
  if (
    typeof compatibility !== 'string' || !VERDICTS.includes(compatibility) ||
    typeof summary !== 'string' || summary.trim().length === 0 ||
    !isTextList(obligations) || !isTextList(actions)
  ) {
    return undefined;
  }
  return { compatibility: compatibility as Verdict, summary: summary.trim(), obligations, actions };
}

export function formatExplanation(explanation: LicenseExplanation, language: 'en' | 'es'): string {
  const labels = LABELS[language];
  const list = (title: string, items: string[]) =>
    items.length > 0 ? `\n\n${title}:\n${items.map((item) => `- ${item}`).join('\n')}` : '';

  return (
    `${labels.verdict}: ${labels[explanation.compatibility]}\n\n${explanation.summary}` +
    list(labels.obligations, explanation.obligations) +
    list(labels.actions, explanation.actions)
  );
}
