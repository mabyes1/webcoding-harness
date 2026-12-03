import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ToolFailure } from '../../src/core/errors.ts';
import { readFile, type ReadFileArgs } from '../../src/core/read-file.ts';
import { Workspace } from '../../src/core/workspace.ts';
import { renderReadFile } from '../../src/tools/read-file.ts';
import { renderFailure } from '../../src/tools/tool.ts';
import { makeTree, tempDir, type FileSpec } from '../helpers.ts';

interface GoldenCase {
  name: string;
  cwd: string;
  args: ReadFileArgs;
  result?: Record<string, unknown>;
  failure?: { code: string; message: string; category: string; retryable: boolean; details: Record<string, unknown> };
  text: unknown;
}

const golden = JSON.parse(readFileSync(new URL('../golden/read-file.json', import.meta.url), 'utf8')) as {
  files: FileSpec[];
  cases: GoldenCase[];
};

/** The golden file records long strings as a digest; shrink ours the same way before comparing. */
function compact(value: unknown): unknown {
  if (typeof value === 'string' && value.length > 2000) {
    const data = Buffer.from(value, 'utf8');
    return { $sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length };
  }
  if (Array.isArray(value)) return value.map(compact);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, compact(item)]));
  }
  return value;
}

/** Swap the `{ROOT}` placeholder and the real workspace root in every string of a value. */
function replaceAll(value: unknown, from: string, to: string): unknown {
  if (typeof value === 'string') return value.replaceAll(from, to);
  if (Array.isArray(value)) return value.map((item) => replaceAll(item, from, to));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaceAll(item, from, to)]));
  }
  return value;
}

test('read_file answers every recorded case like the reference implementation', async (t) => {
  const root = await tempDir(t);
  await makeTree(root, golden.files);
  const workspace = await Workspace.open(root);

  for (const recorded of golden.cases) {
    await t.test(recorded.name, async () => {
      const cwd = path.join(workspace.root, ...recorded.cwd.split('/').filter((part) => part !== '.'));
      const args = replaceAll(recorded.args, '{ROOT}', workspace.root) as ReadFileArgs;
      let actual: { result?: unknown; failure?: unknown; text: string };
      try {
        const result = await readFile(args, (rawPath) => workspace.resolveExistingAt(cwd, rawPath));
        actual = { result: { ...result, ok: true }, text: renderReadFile(result) };
      } catch (error) {
        if (!(error instanceof ToolFailure)) throw error;
        const failure = {
          code: error.code,
          message: error.message,
          category: error.category,
          retryable: error.retryable,
          details: error.details,
        };
        actual = { failure, text: renderFailure({ error: failure }) };
      }
      const portable = compact(replaceAll(actual, workspace.root, '{ROOT}')) as typeof actual;
      assert.deepEqual(portable.failure, recorded.failure);
      assert.deepEqual(portable.result, recorded.result);
      assert.deepEqual(portable.text, recorded.text);
    });
  }
});
