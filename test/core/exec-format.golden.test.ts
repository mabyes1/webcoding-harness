import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ToolFailure } from '../../src/core/errors.ts';
import { formatSessionOutput } from '../../src/core/exec/format.ts';
import { ExecRegistry, type ReadOutputArgs, type SnapshotArgs } from '../../src/core/exec/registry.ts';
import { ExecSession } from '../../src/core/exec/session.ts';
import { renderExec, renderReadOutput } from '../../src/tools/exec.ts';

type Step =
  | { call: SnapshotArgs }
  | { read: ReadOutputArgs }
  | { stdout?: string; stderr?: string; exit?: number; timed_out?: boolean; signal?: string };

interface Golden {
  cases: {
    name: string;
    buffer_limit: number | null;
    steps: Step[];
    answers: { result?: Record<string, unknown>; text?: string; failure?: { code: string; message: string; category: string } }[];
  }[];
}

const golden = JSON.parse(readFileSync(new URL('../golden/exec-format.json', import.meta.url), 'utf8')) as Golden;

test('command results are formatted like the reference implementation', async (t) => {
  for (const recorded of golden.cases) {
    await t.test(recorded.name, () => {
      // No process is started: the session is filled by hand, then asked for results.
      const session = new ExecSession('S1', recorded.buffer_limit ?? undefined);
      const registry = new ExecRegistry();
      registry.adopt(session);
      const answers: Golden['cases'][number]['answers'] = [];

      for (const step of recorded.steps) {
        if ('call' in step) {
          const args = step.call;
          const snapshot = session.snapshot(args.max_output_bytes ?? 65536, {
            ...(args.after_cursor ? { afterCursor: { stdout: args.after_cursor.stdout ?? 0, stderr: args.after_cursor.stderr ?? 0 } } : {}),
            outputMode: args.output_mode ?? 'delta',
            tailLines: args.tail_lines ?? 20,
          });
          snapshot.elapsed_ms = 1234;
          const result = formatSessionOutput(session, snapshot, args);
          answers.push({ result, text: renderExec(result) });
        } else if ('read' in step) {
          try {
            const result = registry.readOutput(step.read, null);
            answers.push({ result, text: renderReadOutput(result) });
          } catch (error) {
            if (!(error instanceof ToolFailure)) throw error;
            answers.push({ failure: { code: error.code, message: error.message, category: error.category } });
          }
        } else {
          if (step.stdout) session.stdout.append(Buffer.from(step.stdout, 'utf8'));
          if (step.stderr) session.stderr.append(Buffer.from(step.stderr, 'utf8'));
          if (step.exit !== undefined) {
            session.exitCode = step.exit;
            session.timedOut = step.timed_out ?? false;
            session.signalName = step.signal ?? null;
            session.completedAt = Date.now();
            registry.adopt(session);
          }
        }
      }

      assert.equal(answers.length, recorded.answers.length);
      for (const [index, expected] of recorded.answers.entries()) {
        const actual = JSON.parse(JSON.stringify(answers[index]));
        assert.deepEqual(actual.failure, expected.failure, `answer ${index + 1}: failure`);
        assert.deepEqual(actual.result, expected.result, `answer ${index + 1}: result`);
        assert.equal(actual.text, expected.text, `answer ${index + 1}: text`);
      }
    });
  }
});
