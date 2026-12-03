export type FailureCategory =
  | 'validation'
  | 'security'
  | 'permission'
  | 'not_found'
  | 'runtime'
  | 'conflict'
  | 'connector'
  | 'internal';

export interface FailureOptions {
  category?: FailureCategory;
  retryable?: boolean;
  details?: Record<string, unknown>;
}

/**
 * A failure the model can act on: a wrong path, a denied operation, a missing
 * file. It is reported as a tool result with `isError`, never as a protocol
 * error, so the model sees the code, the message and the recovery hints.
 */
export class ToolFailure extends Error {
  readonly code: string;
  readonly category: FailureCategory;
  readonly retryable: boolean;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, options: FailureOptions = {}) {
    super(message);
    this.name = 'ToolFailure';
    this.code = code;
    this.category = options.category ?? 'runtime';
    this.retryable = options.retryable ?? false;
    this.details = options.details ?? {};
  }
}

const POLICY_DENIED = new Set([
  'PERMISSION_REQUIRED',
  'ABSOLUTE_PATH_DENIED',
  'PATH_OUTSIDE_WORKSPACE',
  'SYMLINK_ESCAPE',
  'WORKSPACE_NOT_ALLOWED',
]);
const TIMEOUT = new Set(['COMMAND_TIMED_OUT', 'TIMEOUT']);
const TOOL_NOT_FOUND = new Set(['EXECUTABLE_NOT_FOUND', 'TOOL_NOT_FOUND']);
const CONNECTOR_FAILURE = new Set(['SESSION_NOT_FOUND', 'SESSION_CLOSED']);
const PROCESS_EXIT = new Set(['PROCESS_EXIT', 'COMMAND_FAILED']);

/** A coarse grouping of error codes, so a client can react without knowing every code. */
export function errorKind(code: string, category: string, message = ''): string {
  if (POLICY_DENIED.has(code)) return 'policy_denied';
  if (TIMEOUT.has(code) || `${code} ${message}`.toLowerCase().includes('timed out')) return 'timeout';
  if (TOOL_NOT_FOUND.has(code)) return 'tool_not_found';
  if (CONNECTOR_FAILURE.has(code) || category === 'connector') return 'connector_failure';
  if (PROCESS_EXIT.has(code)) return 'process_exit';
  return 'runtime_error';
}

/** True for the errno codes that mean "nothing exists at this path". */
export function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}
