// P11: repeats the improved prompt to measure how often the answer has a valid format.
// Usage (from the repository root, with Ollama running): npm run compile && node docs/p11-ai-integration/repeat-improved.js <label> [times]
const fs = require('fs');
const path = require('path');
const out = path.resolve(__dirname, '../../out/llm');
const { buildExplanationMessages, ruleVerdict } = require(path.join(out, 'explanationMessages.js'));
const { responseFormat } = require(path.join(out, 'llmService.js'));
const { parseExplanation } = require(path.join(out, 'explanationParser.js'));

const label = (process.argv[2] ?? 'run').replace(/[^\w-]/g, '');
const times = Number(process.argv[3] ?? 10);
const CASES = [['MPL-2.0', 'MIT'], ['LGPL-3.0', 'MIT'], ['GPL-3.0', 'MIT']];

(async () => {
  const cases = [];
  for (const [detectedLicense, projectLicense] of CASES) {
    const answers = [];
    for (let i = 0; i < times; i++) {
      const response = await fetch('http://localhost:11434/v1/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(60000),
        body: JSON.stringify({ model: 'llama3.2', temperature: 0.2, max_tokens: 1000, stream: false, ...responseFormat('local'),
          messages: buildExplanationMessages({ snippet: '', detectedLicense, projectLicense, locale: 'es' }) })
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      answers.push((await response.json()).choices[0].message.content);
    }
    const parsed = answers.map(parseExplanation);
    const expected = ruleVerdict(detectedLicense, projectLicense);
    cases.push({ detectedLicense, projectLicense, times, validFormat: parsed.filter(Boolean).length,
      sameVerdictAsRules: parsed.filter((p) => p?.compatibility === expected).length, answers });
    console.log(detectedLicense, `valid ${cases.at(-1).validFormat}/${times}`, `verdict ok ${cases.at(-1).sameVerdictAsRules}/${times}`);
  }
  fs.writeFileSync(path.join(__dirname, 'evidence', `format-${label}.json`), JSON.stringify({ date: new Date().toISOString(), model: 'llama3.2', cases }, null, 2) + '\n');
})().catch((e) => { console.error(e.message); process.exit(1); });
