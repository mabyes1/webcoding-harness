import type { Core } from './core.ts';

/**
 * Signs that a failed command needed administrator rights, in English and in
 * Traditional Chinese (Windows reports errors in the system language).
 */
const NEEDS_ELEVATION: readonly RegExp[] = [
  /access is denied/i,
  /access to the path .* is denied/i,
  /requires elevation/i,
  /run (it |this )?as (an )?administrator/i,
  /administrator (rights|privileges|permissions)/i,
  /administrative privileges/i,
  /elevated (privileges|permissions|prompt)/i,
  /UnauthorizedAccess/i,
  /PermissionDenied/,
  /Requested registry access is not allowed/i,
  /SecurityException/,
  /存取被拒/,
  /拒絕存取/,
  /需要提高/,
  /以系統管理員身分/,
  /系統管理員權限/,
  /權限不足/,
  /沒有足夠的權限/,
  /不允許要求的登錄存取/,
];

/**
 * When a command failed for want of administrator rights and this computer has
 * Admin YOLO, what the model should do next. Without this a model tells the
 * user to run the command themselves; it does not go looking for admin_mode.
 */
export function adminHint(core: Core, output: string): string | null {
  const state = core.admin?.cachedState();
  if (!state?.installed) return null;
  if (!NEEDS_ELEVATION.some((pattern) => pattern.test(output))) return null;
  const lead = 'This looks like it needs administrator rights.';
  if (state.open && state.expires_at) {
    return `${lead} Admin YOLO is open until ${state.expires_at}: run the command again with exec_admin_command.`;
  }
  if (state.locked_until) {
    return `${lead} Admin YOLO is locked after wrong codes until ${state.locked_until}; tell the user, and let them run it themselves.`;
  }
  return `${lead} This computer has Admin YOLO: call admin_mode with action "open" and a clear reason; the user approves it on their computer (the call waits for them). Then run the command with exec_admin_command. Do not ask the user for codes in the chat.`;
}

/** Adds `admin_hint` to a finished, failed command's result when the hint applies. */
export function withAdminHint<T extends Record<string, unknown>>(result: T, core: Core): T {
  const failed = typeof result.exit_code === 'number' && result.exit_code !== 0;
  if (!failed) return result;
  const output = `${typeof result.stdout === 'string' ? result.stdout : ''}\n${typeof result.stderr === 'string' ? result.stderr : ''}`;
  const hint = adminHint(core, output);
  return hint ? { ...result, admin_hint: hint } : result;
}

/** One line for server_info and check_exec_environment, or null when there is no Admin YOLO here. */
export function describeAdmin(state: { installed: boolean; open: boolean; expires_at: string | null; locked_until: string | null } | null | undefined): string | null {
  if (!state?.installed) return null;
  if (state.open && state.expires_at) return `Admin YOLO: open until ${state.expires_at}; exec_admin_command runs commands as administrator.`;
  if (state.locked_until) return `Admin YOLO: installed, locked after wrong codes until ${state.locked_until}.`;
  return 'Admin YOLO: installed and closed. For a command that needs administrator rights, call admin_mode with action "open" and your reason; the user approves it on their computer.';
}