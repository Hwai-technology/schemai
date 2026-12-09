// P10 - Fase 7: auditoría por mutación.
// Inyecta en cada implementación el MISMO fallo semántico (uno por propiedad del DSM),
// ejecuta `npm test` y comprueba si la batería de pruebas de ese experimento lo detecta.
// Cada mutación se revierte restaurando el fichero original.
// Uso: node tools/mutation-audit.js
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');

const MUTATIONS = {
  A: [
    ['M1', 'P1', 'Además de SecretStorage, guarda la credencial en los ajustes',
      "        await this.secrets.store(SECRET_KEYS[kind], normalized);\n    }",
      "        await this.secrets.store(SECRET_KEYS[kind], normalized);\n        await this.configuration.getConfiguration('schemaAI').update(kind, normalized, CONFIGURATION_TARGET.Global);\n    }"],
    ['M2', 'P2', 'La API key del LLM usa la misma clave que el token de GitHub',
      "llmApiKey: 'schemaAI.llmApiKey',", "llmApiKey: 'schemaAI.githubToken',"],
    ['M3', 'P3', 'Acepta credenciales vacías',
      'return trimmed.length > 0 ? trimmed : undefined;', 'return trimmed;'],
    ['M4a', 'P4', 'Escribe el valor de la credencial en la consola',
      '        const normalized = normalize(value);', '        const normalized = normalize(value);\n        console.log(`stored ${kind}: ${normalized}`);'],
    ['M4b', 'P4', 'El error de fallo de almacenamiento incluye el valor',
      "        await this.secrets.store(SECRET_KEYS[kind], normalized);\n    }",
      "        try { await this.secrets.store(SECRET_KEYS[kind], normalized); } catch { throw new Error('could not store ' + normalized); }\n    }"],
    ['M5a', 'P5', 'No elimina el ajuste antiguo en texto plano',
      'await config.update(LEGACY_GITHUB_TOKEN_KEY, undefined, target);', 'void target;'],
    ['M5b', 'P5', 'La migración sobrescribe un secreto ya existente',
      "if (await this.isConfigured('githubToken')) {", 'if (false) {'],
    ['M6', 'P6', 'Borrar no elimina nada',
      'await this.secrets.delete(SECRET_KEYS[kind]);', 'void kind;'],
    ['M7a', 'P7', 'Si SecretStorage falla, guarda en los ajustes (fallback inseguro)',
      "        await this.secrets.store(SECRET_KEYS[kind], normalized);\n    }",
      "        try { await this.secrets.store(SECRET_KEYS[kind], normalized); } catch { await this.configuration.getConfiguration('schemaAI').update(kind, normalized, CONFIGURATION_TARGET.Global); }\n    }"],
    ['M7b', 'P7', 'Elimina el ajuste antiguo ANTES de guardar el secreto',
      "        let result: MigrationResult;\n        if (await this.isConfigured('githubToken')) {",
      "        await this.clearLegacy(config, present.map((s) => s.target));\n        let result: MigrationResult;\n        if (await this.isConfigured('githubToken')) {"],
  ],
  B: [
    ['M1', 'P1', 'Además de SecretStorage, guarda la credencial en los ajustes',
      '      await this.secrets.store(SECRET_KEYS[kind], normalized);\n    } catch {\n      // P7',
      "      await this.secrets.store(SECRET_KEYS[kind], normalized);\n      await this.getConfiguration('schemaAI').update(kind, normalized, 1 as vscode.ConfigurationTarget);\n    } catch {\n      // P7"],
    ['M2', 'P2', 'La API key del LLM usa la misma clave que el token de GitHub',
      "export const LLM_SECRET_KEY = 'schemaAI.llmApiKey';", "export const LLM_SECRET_KEY = 'schemaAI.githubToken';"],
    ['M3', 'P3', 'Acepta credenciales vacías',
      'if (trimmed.length === 0) {', 'if (trimmed.length === -1) {'],
    ['M4a', 'P4', 'Escribe el valor de la credencial en la consola',
      '    const normalized = normalizeCredential(kind, value);', '    const normalized = normalizeCredential(kind, value);\n    console.log(`stored ${kind}: ${normalized}`);'],
    ['M4b', 'P4', 'El error de fallo de almacenamiento incluye el valor',
      '`The ${LABELS[kind]} could not be saved in the secure storage.`', '`The ${LABELS[kind]} could not be saved: ${normalized}`'],
    ['M5a', 'P5', 'No elimina el ajuste antiguo en texto plano',
      'await config.update(LEGACY_SETTING, undefined, t.target as vscode.ConfigurationTarget);', 'void t;'],
    ['M5b', 'P5', 'La migración sobrescribe un secreto ya existente',
      'if (existing !== undefined) {', 'if (false) {'],
    ['M6', 'P6', 'Borrar no elimina nada',
      'await this.secrets.delete(SECRET_KEYS[kind]);', 'void kind;'],
    ['M7a', 'P7', 'Si SecretStorage falla, guarda en los ajustes (fallback inseguro)',
      '      // P7: no fallback to settings/state; error without the value.\n',
      "      await this.getConfiguration('schemaAI').update(kind, normalized, 1 as vscode.ConfigurationTarget); return;\n"],
    ['M7b', 'P7', 'Elimina el ajuste antiguo ANTES de guardar el secreto',
      '    let result: MigrationResult;\n    if (legacyValue === undefined) {',
      '    for (const t of targets) { await config.update(LEGACY_SETTING, undefined, t.target as vscode.ConfigurationTarget); }\n    let result: MigrationResult;\n    if (legacyValue === undefined) {'],
  ],
};

function runTests(dir) {
  const r = spawnSync('npm', ['test'], { cwd: dir, shell: true, encoding: 'utf8' });
  const out = (r.stdout || '') + (r.stderr || '');
  const compileError = /error TS\d+/.test(out);
  const passing = (out.match(/(\d+) passing/) || [])[1];
  const failing = (out.match(/(\d+) failing/) || [])[1];
  return { ok: r.status === 0, compileError, passing, failing };
}

const results = [];
for (const exp of ['A', 'B']) {
  const dir = path.join(root, `experiment-${exp}`);
  const file = path.join(dir, 'src', 'credentialStore.ts');
  const original = fs.readFileSync(file, 'utf8');
  const base = original.replace(/\r\n/g, '\n');
  const baseline = runTests(dir);
  console.log(`== Experiment ${exp}: baseline ok=${baseline.ok} passing=${baseline.passing}`);
  for (const [id, prop, desc, from, to] of MUTATIONS[exp]) {
    const count = base.split(from).length - 1;
    if (count !== 1) {
      results.push({ exp, id, prop, desc, verdict: `NOT APPLIED (${count} matches)` });
      continue;
    }
    fs.writeFileSync(file, base.replace(from, to));
    const r = runTests(dir);
    const verdict = r.compileError ? 'COMPILE ERROR' : r.ok ? 'SURVIVED (not detected)' : `KILLED (${r.failing} failing)`;
    results.push({ exp, id, prop, desc, verdict });
    console.log(`${exp} ${id} ${prop}: ${verdict}`);
    fs.writeFileSync(file, original);
  }
  const after = runTests(dir);
  console.log(`== Experiment ${exp}: restored ok=${after.ok} passing=${after.passing}`);
}
fs.writeFileSync(path.join(root, 'report', 'mutation-results.json'), JSON.stringify(results, null, 2));
