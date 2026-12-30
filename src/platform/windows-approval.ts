import { spawn } from 'node:child_process';
import path from 'node:path';
import { APPROVAL_TITLE } from '../core/desktop.ts';
import type { ApprovalProvider, ApprovalRequest } from '../core/permissions.ts';

/** `WScript.Shell.Popup` returns 6 for Yes, 7 for No and -1 when the time runs out. */
const POPUP_YES = 6;
/** Yes/No buttons, warning icon, No as the default button, kept above other windows. */
const POPUP_STYLE = 4 + 48 + 256 + 4096;

/**
 * Ask for approval with a Yes/No dialog on the Windows desktop.
 *
 * It needs the server to run in the signed-in user's session, which is how the
 * server is meant to be started. The dialog closes itself, as a refusal, when
 * nobody answers in time.
 */
export function windowsDialogApproval(): ApprovalProvider {
  return {
    method: 'windows-dialog',
    request(request) {
      return new Promise((resolve) => {
        const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        // The text travels in environment variables, so nothing in a command line can be read as script.
        const script =
          '$shell = New-Object -ComObject WScript.Shell; ' +
          `exit $shell.Popup($env:WCH_APPROVAL_TEXT, [int]$env:WCH_APPROVAL_TIMEOUT, $env:WCH_APPROVAL_TITLE, ${POPUP_STYLE})`;
        const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
          windowsHide: true,
          stdio: 'ignore',
          env: {
            ...process.env,
            WCH_APPROVAL_TITLE: APPROVAL_TITLE,
            WCH_APPROVAL_TEXT: dialogText(request),
            WCH_APPROVAL_TIMEOUT: String(Math.max(1, Math.round(request.timeoutSeconds))),
          },
        });
        child.once('error', () => resolve(false));
        child.once('exit', (code) => resolve(code === POPUP_YES));
      });
    },
  };
}

export function dialogText(request: ApprovalRequest): string {
  const subject = request.subject.length > 700 ? `${request.subject.slice(0, 700)} ...` : request.subject;
  const duration =
    request.scope === 'session'
      ? `this kind of operation for the next ${Math.round(request.ttlSeconds / 60) || 1} minute(s)`
      : 'this one operation, once';
  return [
    'An AI assistant is asking to do something that cannot be undone:',
    '',
    subject,
    '',
    `Its reason: ${request.reason}`,
    `Yes allows ${duration}.`,
    '',
    `No, or no answer within ${Math.round(request.timeoutSeconds)} seconds, refuses it.`,
  ].join('\r\n');
}
