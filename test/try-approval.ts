/**
 * Show the real approval dialog once and print what was answered.
 *
 *   node test/try-approval.ts
 *
 * Not part of the test suite, because it needs a person at the screen. Use it
 * to see what an approval request looks like and to check that Yes, No and
 * the timeout are reported correctly.
 */
import { windowsDialogApproval } from '../src/platform/windows-approval.ts';

if (process.platform !== 'win32') {
  console.error('The dialog provider is Windows-only.');
  process.exit(1);
}

const timeoutSeconds = Number(process.argv[2] ?? 30);
console.log(`Showing the approval dialog (it closes itself as a refusal after ${timeoutSeconds} seconds)...`);
const began = Date.now();
const approved = await windowsDialogApproval().request({
  toolName: 'exec_command',
  permission: 'destructive_command',
  reason: 'Clean the build output before a fresh build',
  subject: 'Remove-Item -Recurse -Force .\\build',
  scope: 'once',
  ttlSeconds: 300,
  timeoutSeconds,
  owner: null,
});
console.log(`${approved ? 'APPROVED' : 'REFUSED'} after ${((Date.now() - began) / 1000).toFixed(1)} seconds.`);
