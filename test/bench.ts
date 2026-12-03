/**
 * Time list_files and search_text on a real directory tree.
 *
 *   node test/bench.ts <workspace-root> [sub/path] [query]
 *
 * Not part of the test suite. Use it to check that walking and searching stay
 * usable on a workspace of realistic size.
 */
import path from 'node:path';
import { listFiles, type FileScope } from '../src/core/list-files.ts';
import { searchText } from '../src/core/search-text.ts';
import { Workspace } from '../src/core/workspace.ts';

const [root, sub = '.', query = 'TODO'] = process.argv.slice(2);
if (!root) {
  console.error('usage: node test/bench.ts <workspace-root> [sub/path] [query]');
  process.exit(1);
}

const workspace = await Workspace.open(root);
const scope: FileScope = {
  workspace,
  resolveExisting: (rawPath) => workspace.resolveExistingAt(workspace.root, rawPath),
};

async function timed<T>(label: string, run: () => Promise<T>, describe: (value: T) => string): Promise<void> {
  const began = performance.now();
  const value = await run();
  console.log(`${label}: ${describe(value)} in ${Math.round(performance.now() - began)} ms`);
}

console.log(`workspace ${workspace.root}, path ${path.posix.normalize(sub)}`);
await timed(
  'list_files',
  () => listFiles({ path: sub, max_results: 50000 }, scope),
  (result) => `${result.files.length} files${result.truncated ? ' (truncated)' : ''}`,
);
await timed(
  `search_text ${JSON.stringify(query)}`,
  () => searchText({ query, path: sub }, scope),
  (result) => `${result.total_matches} matches in ${new Set(result.matches.map((match) => match.path)).size} files`,
);
