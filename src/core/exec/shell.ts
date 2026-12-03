import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';

const IS_WINDOWS = process.platform === 'win32';

export interface ShellCommand {
  file: string;
  args: string[];
  /** Human-readable name of the shell, reported by diagnostics. */
  name: string;
  /** Pass `args` to the program exactly as written (Windows only). */
  verbatim?: boolean;
}

let windowsShell: Promise<string> | undefined;

/** PowerShell 7 when it is installed, otherwise the Windows PowerShell that ships with the system. */
function findWindowsShell(): Promise<string> {
  windowsShell ??= (async () => {
    const candidates = [
      ...(process.env.PATH ?? '').split(path.delimiter).map((directory) => path.join(directory, 'pwsh.exe')),
      path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
    ];
    for (const candidate of candidates) {
      if (await access(candidate).then(() => true, () => false)) return candidate;
    }
    return path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  })();
  return windowsShell;
}

/** How to run one command line in the platform's shell. */
export async function shellCommand(command: string): Promise<ShellCommand> {
  if (!IS_WINDOWS) {
    return { file: '/bin/sh', args: ['-c', command], name: 'sh' };
  }
  const shell = await findWindowsShell();
  // Make the pipes UTF-8 in both directions, for PowerShell itself and for the native programs it starts,
  // and keep colour escape codes out of what the model reads.
  const prefix =
    '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false); ' +
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); ' +
    '$OutputEncoding=[Console]::OutputEncoding; ' +
    "if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' }; ";
  // -EncodedCommand takes UTF-16LE base64, which sidesteps every quoting rule on the way in.
  const encoded = Buffer.from(prefix + command, 'utf16le').toString('base64');
  // Two things must be in place before PowerShell starts, so they cannot go in the prefix:
  // - `chcp 65001`: PowerShell decodes piped stdin with the console code page it finds at startup.
  // - `-OutputFormat Text`: with an encoded command it otherwise writes errors as CLIXML.
  const powershell = `"${shell}" -NoLogo -NoProfile -ExecutionPolicy Bypass -OutputFormat Text -EncodedCommand ${encoded}`;
  return {
    file: process.env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/s', '/c', `"chcp 65001>nul & ${powershell}"`],
    name: path.basename(shell, '.exe'),
    verbatim: true,
  };
}

export function spawnShell(shell: ShellCommand, cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  return spawn(shell.file, shell.args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: shell.verbatim ?? false,
    // On POSIX the command leads its own process group, so the whole group can be signalled at once.
    detached: !IS_WINDOWS,
  });
}

export type StopSignal = 'TERM' | 'KILL' | 'INT';

/**
 * Stop a command together with everything it started.
 *
 * Windows has no signals: the process tree is ended with `taskkill`, forcibly
 * for KILL. A process whose parent already exited is no longer part of the
 * tree and survives; that is the one case this cannot reach.
 */
export function stopTree(child: ChildProcess, signal: StopSignal): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  if (IS_WINDOWS) {
    return new Promise((resolve) => {
      const args = ['/PID', String(pid), '/T', ...(signal === 'KILL' ? ['/F'] : [])];
      execFile('taskkill', args, { windowsHide: true, timeout: 5000 }, (error) => {
        // Console programs ignore a polite taskkill; fall back to ending the tree forcibly.
        if (error && signal !== 'KILL') {
          execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => resolve());
        } else {
          resolve();
        }
      });
    });
  }
  try {
    process.kill(-pid, `SIG${signal}`);
  } catch {
    child.kill(`SIG${signal}`);
  }
  return Promise.resolve();
}
