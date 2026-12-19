import 'mocha';
import * as assert from 'assert';
import type { AnalysisOutcome } from '../../core/analysisPipeline';
import {
  INSUFFICIENT_CODE_MESSAGE,
  QUERY_REJECTED_MESSAGE,
  LOGIN_COMMAND,
  OFFLINE_MESSAGE,
  presentAnalysisStatus,
  RETRY_ACTION,
  SIGN_IN_ACTION,
  StatusContext,
  StatusPresenterDeps
} from '../../core/analysisStatusPresenter';

interface Shown {
  kind: 'warning' | 'info';
  message: string;
  items: string[];
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Fake window/commands: `answer` is the button the user clicks (undefined = dismissed). */
const fakeDeps = (answer?: string | 'never') => {
  const shown: Shown[] = [];
  const executed: string[] = [];
  const reply = (): Thenable<string | undefined> =>
    answer === 'never' ? new Promise<string | undefined>(() => undefined) : Promise.resolve(answer);
  const deps: StatusPresenterDeps = {
    window: {
      showWarningMessage: (message, ...items) => {
        shown.push({ kind: 'warning', message, items });
        return reply();
      },
      showInformationMessage: (message, ...items) => {
        shown.push({ kind: 'info', message, items });
        return reply();
      }
    },
    commands: {
      executeCommand: async (command: string) => {
        executed.push(command);
        return undefined;
      }
    },
    formatTime: (date) => date.toISOString().slice(11, 16)
  };
  return { deps, shown, executed };
};

const context = (overrides: Partial<StatusContext> = {}) => {
  const state = { retries: 0 };
  const ctx: StatusContext = {
    isManual: false,
    minLines: 3,
    retry: () => {
      state.retries++;
    },
    ...overrides
  };
  return { ctx, state };
};

const outcome = (status: AnalysisOutcome['status'], extra: Partial<AnalysisOutcome> = {}): AnalysisOutcome => ({
  status,
  findings: [],
  ...extra
});

describe('presentAnalysisStatus (HU-07: what the user sees when the code could not be checked)', () => {
  it('lets the findings of an ok analysis be reported, without any message', () => {
    const { deps, shown } = fakeDeps();
    assert.strictEqual(presentAnalysisStatus(outcome('ok'), deps, context().ctx), true);
    assert.deepStrictEqual(shown, []);
  });

  it('warns a signed-out user with a "Sign in" button that runs schemaAI.login', async () => {
    const { deps, shown, executed } = fakeDeps(SIGN_IN_ACTION);

    const proceed = presentAnalysisStatus(outcome('not-signed-in'), deps, context().ctx);
    await flush();

    assert.strictEqual(proceed, false);
    assert.strictEqual(shown.length, 1);
    assert.strictEqual(shown[0].kind, 'warning');
    assert.ok(/sign in/i.test(shown[0].message), shown[0].message);
    assert.ok(shown[0].message.includes('NOT checked'), 'must not look like a clean result');
    assert.deepStrictEqual(shown[0].items, [SIGN_IN_ACTION]);
    assert.deepStrictEqual(executed, [LOGIN_COMMAND]);
    assert.strictEqual(LOGIN_COMMAND, 'schemaAI.login');
  });

  it('does nothing more when the sign-in warning is dismissed', async () => {
    const { deps, executed } = fakeDeps(undefined);
    presentAnalysisStatus(outcome('not-signed-in'), deps, context().ctx);
    await flush();
    assert.deepStrictEqual(executed, []);
  });

  it('warns about the rate limit with the retry time and a "Retry" button that analyses again', async () => {
    const { deps, shown } = fakeDeps(RETRY_ACTION);
    const { ctx, state } = context();

    const proceed = presentAnalysisStatus(
      outcome('rate-limited', { retryAt: new Date('2026-12-19T10:42:00Z') }),
      deps,
      ctx
    );
    await flush();

    assert.strictEqual(proceed, false);
    assert.strictEqual(shown[0].kind, 'warning');
    assert.ok(/rate limit/i.test(shown[0].message), shown[0].message);
    assert.ok(shown[0].message.includes('10:42'), shown[0].message);
    assert.ok(shown[0].message.includes('NOT checked'));
    assert.deepStrictEqual(shown[0].items, [RETRY_ACTION]);
    assert.strictEqual(state.retries, 1);
  });

  it('still warns about the rate limit when the retry time is unknown', () => {
    const { deps, shown } = fakeDeps();
    presentAnalysisStatus(outcome('rate-limited'), deps, context().ctx);
    assert.ok(/rate limit/i.test(shown[0].message));
    assert.ok(/few minutes/i.test(shown[0].message), shown[0].message);
  });

  it('warns that GitHub could not be reached and the code was NOT checked, with "Retry"', async () => {
    const { deps, shown } = fakeDeps(RETRY_ACTION);
    const { ctx, state } = context();

    const proceed = presentAnalysisStatus(outcome('offline'), deps, ctx);
    await flush();

    assert.strictEqual(proceed, false);
    assert.strictEqual(shown[0].kind, 'warning');
    assert.strictEqual(shown[0].message, OFFLINE_MESSAGE);
    assert.strictEqual(OFFLINE_MESSAGE, 'SchemAI: Could not reach GitHub, the code was NOT checked.');
    assert.deepStrictEqual(shown[0].items, [RETRY_ACTION]);
    assert.strictEqual(state.retries, 1);
  });

  it('explains a too-short selection only when the user asked for the analysis', () => {
    const manual = fakeDeps();
    assert.strictEqual(presentAnalysisStatus(outcome('too-short'), manual.deps, context({ isManual: true, minLines: 5 }).ctx), false);
    assert.strictEqual(manual.shown.length, 1);
    assert.strictEqual(manual.shown[0].kind, 'info');
    assert.ok(manual.shown[0].message.includes('5'), manual.shown[0].message);

    const automatic = fakeDeps();
    assert.strictEqual(presentAnalysisStatus(outcome('too-short'), automatic.deps, context({ isManual: false }).ctx), false);
    assert.deepStrictEqual(automatic.shown, [], 'short pastes are skipped silently');
  });

  it('never waits for the user to click (the analysis queue must not be blocked)', () => {
    const { deps } = fakeDeps('never');
    // Returns synchronously even though the notification is still open.
    assert.strictEqual(presentAnalysisStatus(outcome('offline'), deps, context().ctx), false);
    assert.strictEqual(presentAnalysisStatus(outcome('not-signed-in'), deps, context().ctx), false);
  });

  it('says the code could not be checked when there was not enough distinctive code (review #82 A2)', () => {
    const { deps, shown } = fakeDeps();

    const proceed = presentAnalysisStatus(
      outcome('not-checked', { notCheckedReason: 'insufficient-code' }),
      deps,
      context({ isManual: true }).ctx
    );

    assert.strictEqual(proceed, false, 'never reported as a result');
    assert.strictEqual(INSUFFICIENT_CODE_MESSAGE, 'SchemAI could not check this fragment: not enough distinctive code to search.');
    assert.deepStrictEqual(shown, [{ kind: 'warning', message: INSUFFICIENT_CODE_MESSAGE, items: [] }]);
  });

  it('skips an automatic paste without enough distinctive code silently, like a short one', () => {
    const { deps, shown } = fakeDeps();
    assert.strictEqual(
      presentAnalysisStatus(outcome('not-checked', { notCheckedReason: 'insufficient-code' }), deps, context({ isManual: false }).ctx),
      false
    );
    assert.deepStrictEqual(shown, []);
  });

  it('says GitHub rejected the query, for manual and automatic analyses (review #82 A3)', () => {
    for (const isManual of [true, false]) {
      const { deps, shown } = fakeDeps();
      const proceed = presentAnalysisStatus(
        outcome('not-checked', { notCheckedReason: 'query-rejected' }),
        deps,
        context({ isManual }).ctx
      );
      assert.strictEqual(proceed, false);
      assert.strictEqual(QUERY_REJECTED_MESSAGE, 'SchemAI could not check this fragment: the search query was rejected by GitHub.');
      assert.deepStrictEqual(shown, [{ kind: 'warning', message: QUERY_REJECTED_MESSAGE, items: [] }]);
      assert.ok(!shown.some((s) => s.message === OFFLINE_MESSAGE));
    }
  });
});
