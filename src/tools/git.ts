import * as z from 'zod/v4';
import { openOwnerView } from '../core/core.ts';
import {
  gitDiff,
  gitLog,
  gitStatus,
  type GitDiffResult,
  type GitLogResult,
  type GitStatusResult,
} from '../core/git.ts';
import { defineTool, renderToolCall } from './tool.ts';

export const gitStatusTool = defineTool({
  name: 'git_status',
  title: 'Git status',
  description:
    'Use to inspect tracked, staged, modified, and untracked changes for the repository containing a path.',
  input: {
    path: z.string().default('.'),
    include_untracked: z.boolean().default(true),
    max_entries: z.int().min(1).max(10000).default(1000),
  },
  readOnly: true,
  idempotent: true,
  async run(args, context) {
    return gitStatus(args, await openOwnerView(context.core, context.owner));
  },
  render: renderGitStatus,
});

/** The same shape as `git status --short --branch`. */
export function renderGitStatus(result: GitStatusResult): string {
  if (!result.is_repo) {
    return 'Not a Git repository.';
  }
  const lines = [`## ${result.branch || 'detached'}`];
  for (const entry of result.entries) {
    lines.push(`${entry.index_status}${entry.worktree_status} ${entry.path}`);
  }
  if (result.entries.length === 0) {
    lines.push('Working tree clean.');
  }
  if (result.truncated) {
    lines.push('… status entries truncated; narrow path or raise max_entries.');
  }
  return lines.join('\n');
}

export const gitDiffTool = defineTool({
  name: 'git_diff',
  title: 'Git diff',
  description: 'Use to review exact staged or unstaged code changes before judging or finishing an edit.',
  input: {
    path: z.string().optional(),
    paths: z.array(z.string()).optional(),
    staged: z.boolean().default(false),
    unstaged: z.boolean().default(true),
    context_lines: z.int().min(0).max(20).default(3),
    max_bytes: z.int().min(1).max(1048576).default(262144),
  },
  readOnly: true,
  idempotent: true,
  async run(args, context) {
    return gitDiff(args, await openOwnerView(context.core, context.owner));
  },
  render: renderGitDiff,
});

export function renderGitDiff(result: GitDiffResult): string {
  const text = result.diff || 'No diff.';
  return result.truncated ? `${text}\n… diff truncated; raise max_bytes or diff specific paths.` : text;
}

export const gitLogTool = defineTool({
  name: 'git_log',
  title: 'Git log',
  description: 'Use to inspect recent commit history for a repository or path without reading patch contents.',
  input: {
    path: z.string().default('.'),
    ref: z.string().default('HEAD'),
    max_count: z.int().min(1).max(100).default(20),
    skip: z.int().min(0).max(10000).default(0),
  },
  readOnly: true,
  idempotent: true,
  async run(args, context) {
    return gitLog(args, await openOwnerView(context.core, context.owner));
  },
  render: renderGitLog,
});

export function renderGitLog(result: GitLogResult): string {
  if (result.commits.length === 0) {
    return 'No commits found.';
  }
  const text = result.commits.map((commit) => `${commit.short_hash} ${commit.subject}`).join('\n');
  if (!result.truncated) {
    return text;
  }
  const next = result.next_action
    ? `; continue with ${renderToolCall(result.next_action.tool, result.next_action.arguments)}.`
    : '; raise max_count or use skip.';
  return `${text}\n… more commits available${next}`;
}
