import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { ExecRegistry, MAX_ACTIVE_SESSIONS, type StartArgs } from '../../src/core/exec/registry.ts';
import { renderExec, renderReadOutput } from '../../src/tools/exec.ts';
import { tempDir } from '../helpers.ts';

const IS_WINDOWS = process.platform === 'win32';

/** The same small programs in PowerShell (Windows) and sh (elsewhere). */
const sh = (windows: string, posix: string) => (IS_WINDOWS ? windows : posix);
const SLEEP_LONG = sh('Start-Sleep -Seconds 60', 'sleep 60');

async function harness(t: TestContext) {
  const registry = new ExecRegistry();
  // Registered before the temporary directory, so commands are stopped before it is removed.
  t.after(() => registry.close());
  const cwd = await tempDir(t);
  const run = (cmd: string, extra: Partial<StartArgs> = {}) =>
    registry.start({ cmd, cwd, owner: null, yield_time_ms: 20000, ...extra });
  return { cwd, registry, run };
}

test('a command returns its output, exit code and how long it took', async (t) => {
  const { run } = await harness(t);
  const result = await run(sh('Write-Output hello', 'echo hello'));
  assert.equal(result.status, 'exited');
  assert.equal(result.exit_code, 0);
  assert.equal(String(result.stdout).trim(), 'hello');
  assert.equal(result.stderr, '');
  assert.equal(result.truncated, false);
  assert.ok(typeof result.elapsed_ms === 'number' && result.elapsed_ms >= 0);
  assert.match(renderExec(result), /^Status: exited \| exit code 0 \| \d+ ms\nhello/);
  assert.equal(result.next_action, undefined, 'a finished command needs no follow-up');
});

test('a command whose call is cancelled before it answers is stopped', async (t) => {
  const { run, registry } = await harness(t);
  const cancel = new AbortController();
  setTimeout(() => cancel.abort(), 500);
  const started = Date.now();
  const result = await run(SLEEP_LONG, { signal: cancel.signal });
  assert.ok(Date.now() - started < 10_000, 'it did not wait for the full yield time');
  assert.notEqual(result.status, 'running');
  assert.equal(registry.activeCount, 0);
});

test('a failing command is labelled, not turned into a tool error', async (t) => {
  const { run } = await harness(t);
  const result = await run(sh('[Console]::Error.WriteLine("boom"); exit 3', 'echo boom >&2; exit 3'));
  assert.equal(result.status, 'exited');
  assert.equal(result.exit_code, 3);
  assert.equal(String(result.stderr).trim(), 'boom');
  assert.equal(result.error_kind, 'process_exit');
  assert.deepEqual(result.process_error, { kind: 'process_exit', exit_code: 3, signal: null });
  assert.match(renderExec(result), /^Status: exited \| exit code 3 \| \d+ ms\nstderr:\nboom/);
});

test('an unknown program fails with a readable message', async (t) => {
  const { run } = await harness(t);
  const result = await run('definitely-not-a-real-program-xyz');
  assert.notEqual(result.exit_code, 0);
  const stderr = String(result.stderr);
  assert.match(stderr, /definitely-not-a-real-program-xyz/);
  // PowerShell would otherwise wrap errors in CLIXML and colour them with escape codes.
  assert.ok(!stderr.includes('CLIXML') && !stderr.includes('\u001b') && !stderr.includes('_x001B_'), stderr);
  // The message is in the system's language, so the "not found" label is only guaranteed in English.
  assert.ok(result.error_kind === 'tool_not_found' || result.error_kind === 'process_exit');
});

test('a program that was not found is labelled when the message says so', async () => {
  const { ExecSession } = await import('../../src/core/exec/session.ts');
  const { addDiagnostics } = await import('../../src/core/exec/format.ts');
  const label = (stderr: string, exitCode: number) => {
    const session = new ExecSession('s');
    session.stderr.append(Buffer.from(stderr));
    session.exitCode = exitCode;
    session.completedAt = Date.now();
    const snapshot = session.snapshot(65536);
    addDiagnostics(snapshot, session);
    return snapshot.error_kind;
  };
  assert.equal(label("foo: The term 'foo' is not recognized as a name of a cmdlet, function", 1), 'tool_not_found');
  assert.equal(label('sh: 1: foo: not found', 127), 'tool_not_found');
  assert.equal(label('bash: foo: command not found', 127), 'tool_not_found');
  assert.equal(label('tests failed', 1), 'process_exit');
  assert.equal(label('', 0), undefined);
});

test('commands run in the given directory with the given environment', async (t) => {
  const { cwd, run } = await harness(t);
  const result = await run(sh('(Get-Location).Path; $env:WCH_TEST_VALUE', 'pwd; echo "$WCH_TEST_VALUE"'), {
    env: { WCH_TEST_VALUE: 'from the caller' },
  });
  const [where, value] = String(result.stdout).trim().split(/\r?\n/);
  assert.equal(path.relative(where!, cwd), '');
  assert.equal(value, 'from the caller');
});

test('non-ASCII text survives in both directions', async (t) => {
  const { cwd, run } = await harness(t);
  const text = '繁體中文 ✓ café';
  const echoed = await run(sh(`Write-Output '${text}'`, `echo '${text}'`));
  assert.equal(String(echoed.stdout).trim(), text);

  const written = await run(sh(`Set-Content -Encoding utf8 out.txt '${text}'`, `printf '%s' '${text}' > out.txt`));
  assert.equal(written.exit_code, 0);
  assert.equal((await readFile(path.join(cwd, 'out.txt'), 'utf8')).replace(/^﻿/, '').trim(), text);

  const piped = await run(sh('$input | ForEach-Object { "got: $_" }', 'while read line; do echo "got: $line"; done'), {
    stdin: `${text}\n`,
    close_stdin: true,
  });
  assert.equal(String(piped.stdout).trim(), `got: ${text}`);
});

test('a long command can be polled, fed input and read to the end', async (t) => {
  const { registry, run } = await harness(t);
  const started = await run(
    sh(
      'Write-Output ready; $line = [Console]::In.ReadLine(); Write-Output "echo: $line"',
      'echo ready; read line; echo "echo: $line"',
    ),
    { yield_time_ms: 1500 },
  );
  assert.equal(started.status, 'running');
  assert.equal(String(started.stdout).trim(), 'ready');
  const next = started.next_action as { tool: string; arguments: { session_id: string; after_cursor: object } };
  assert.equal(next.tool, 'write_stdin');
  assert.match(renderExec(started), /Session still running; poll with write_stdin\(session_id="/);

  const id = next.arguments.session_id;
  const idle = await registry.writeStdin({ session_id: id, yield_time_ms: 200, after_cursor: next.arguments.after_cursor }, null);
  assert.equal(idle.status, 'running');
  assert.equal(idle.stdout, '', 'nothing new since the cursor');

  const answered = await registry.writeStdin({ session_id: id, chars: 'typed by the model\n', yield_time_ms: 10000 }, null);
  assert.match(String(answered.stdout), /echo: typed by the model/);

  const final = await registry.writeStdin({ session_id: id, yield_time_ms: 5000, output_mode: 'full' }, null);
  assert.equal(final.status, 'exited');
  assert.equal(final.exit_code, 0);
  assert.match(String(final.stdout), /ready[\s\S]*echo: typed by the model/);
  await assert.rejects(registry.writeStdin({ session_id: id, chars: 'too late\n' }, null), { code: 'SESSION_CLOSED' });
});

test('a command that runs past its timeout is stopped', async (t) => {
  const { run } = await harness(t);
  const began = Date.now();
  const result = await run(SLEEP_LONG, { timeout_ms: 700 });
  assert.equal(result.status, 'timeout');
  assert.equal(result.timed_out, true);
  assert.equal(result.error_kind, 'timeout');
  assert.ok(Date.now() - began < 15000, 'it did not wait for the full sleep');
  assert.match(renderExec(result), /^Status: timeout .*timed out/);
});

test('kill_session stops a command and everything it started', async (t) => {
  const { cwd, registry, run } = await harness(t);
  // The command starts a child that would write a marker file after a few seconds.
  const child = sh(
    `Start-Process -NoNewWindow powershell -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 4; Set-Content marker.txt x'; Start-Sleep -Seconds 60`,
    '(sleep 4; echo x > marker.txt) & sleep 60',
  );
  const started = await run(child, { yield_time_ms: 1500 });
  assert.equal(started.status, 'running');

  const killed = await registry.kill({ session_id: started.session_id, signal: 'KILL' }, null);
  assert.equal(killed.killed, true);
  assert.equal(killed.status, 'killed');
  assert.equal(killed.signal_sent, 'SIGKILL');

  await new Promise((resolve) => setTimeout(resolve, 5000));
  await assert.rejects(readFile(path.join(cwd, 'marker.txt')), { code: 'ENOENT' }, 'the child was stopped too');
  const after = await registry.writeStdin({ session_id: started.session_id, yield_time_ms: 0 }, null);
  assert.notEqual(after.status, 'running');
});

test('long output is cut to its last lines and the rest can be paged', async (t) => {
  const { registry, run } = await harness(t);
  const result = await run(sh('1..200 | ForEach-Object { "line $_" }', 'i=1; while [ $i -le 200 ]; do echo "line $i"; i=$((i+1)); done'));
  const shown = String(result.stdout).trim().split(/\r?\n/);
  assert.equal(shown.length, 20, 'the default is the last 20 lines');
  assert.equal(shown.at(-1), 'line 200');
  assert.equal(result.truncated, true);
  assert.deepEqual(result.truncated_output_streams, ['stdout']);
  assert.match(renderExec(result), /stdout output truncated; continue with read_output\(output_ref="session:[^"]+:stdout", offset=0\)\.$/);

  // Follow the paging calls exactly as they are handed out, until the stream is complete.
  let call = (result.next_action as { arguments: { output_ref: string; offset: number; limit: number } }).arguments;
  let text = '';
  for (let pages = 0; pages < 50; pages += 1) {
    const page = registry.readOutput(call, null);
    text += page.content;
    if (page.next_offset === null) break;
    assert.match(renderReadOutput(page), /\n\[more: read_output\(output_ref=/);
    call = (page.next_action as { arguments: typeof call }).arguments;
  }
  const all = text.trim().split(/\r?\n/);
  assert.equal(all.length, 200);
  assert.deepEqual([all[0], all[199]], ['line 1', 'line 200']);
});

test('a summary replaces the output when asked for', async (t) => {
  const { run } = await harness(t);
  const result = await run(sh('Write-Output one; Write-Output two', 'echo one; echo two'), { verbosity: 'summary' });
  assert.equal(result.stdout, undefined);
  assert.match(String(result.summary), /^exit 0 \| \d+\.\ds \| 3 lines \| tail: 'two'$/);
  assert.match(renderExec(result), /^Status: exited \| exit code 0 \| \d+ ms\nexit 0 \|/);
});

test('one caller cannot see or touch another caller\'s command', async (t) => {
  const { registry, run } = await harness(t);
  const started = await run(SLEEP_LONG, { owner: 'alice', yield_time_ms: 300 });
  const id = started.session_id;
  await assert.rejects(registry.writeStdin({ session_id: id }, 'bob'), { code: 'SESSION_NOT_FOUND' });
  await assert.rejects(registry.kill({ session_id: id }, 'bob'), { code: 'SESSION_NOT_FOUND' });
  assert.throws(() => registry.readOutput({ output_ref: `session:${id}:stdout` }, null), { code: 'SESSION_NOT_FOUND' });
  assert.equal((await registry.kill({ session_id: id, signal: 'KILL' }, 'alice')).killed, true);
});

test('only so many commands may run at once', async (t) => {
  const { registry, run } = await harness(t);
  const started = await Promise.all(Array.from({ length: MAX_ACTIVE_SESSIONS }, () => run(SLEEP_LONG, { yield_time_ms: 0 })));
  await assert.rejects(run(SLEEP_LONG, { yield_time_ms: 0 }), { code: 'SESSION_LIMIT_REACHED', retryable: true });
  await registry.kill({ session_id: started[0]!.session_id, signal: 'KILL' }, null);
  assert.equal((await run(sh('Write-Output ok', 'echo ok'))).exit_code, 0, 'a freed slot can be used again');
});

test('shutting down stops running commands', async (t) => {
  const { registry, run } = await harness(t);
  const started = await run(SLEEP_LONG, { yield_time_ms: 300 });
  const pid = Number(await pidOf(registry, started.session_id));
  await registry.close();
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.throws(() => process.kill(pid, 0), 'the process is gone');
  await assert.rejects(run('echo x'), { code: 'SESSION_CLOSED' });
});

function pidOf(registry: ExecRegistry, id: string): number | undefined {
  const sessions = (registry as unknown as { active: Map<string, { child: { pid?: number } }> }).active;
  return sessions.get(id)?.child.pid;
}
