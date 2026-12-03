import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { commandSubject, PermissionStore, type GrantKey } from '../../src/core/permissions.ts';
import { isIrreversibleCommand } from '../../src/core/policy.ts';
import { dialogText } from '../../src/platform/windows-approval.ts';

const golden = JSON.parse(readFileSync(new URL('../golden/policy.json', import.meta.url), 'utf8')) as {
  commands: { cmd: string; irreversible: boolean }[];
};

test('the same commands need approval as in the reference implementation', () => {
  const disagreements = golden.commands
    .filter((item) => isIrreversibleCommand(item.cmd) !== item.irreversible)
    .map((item) => `${JSON.stringify(item.cmd)} should be ${item.irreversible ? 'held for approval' : 'allowed'}`);
  assert.deepEqual(disagreements, []);
  assert.ok(golden.commands.filter((item) => item.irreversible).length > 40);
  assert.ok(golden.commands.filter((item) => !item.irreversible).length > 30);
});

test('only an upper-case -D is a forced branch delete', () => {
  assert.equal(isIrreversibleCommand('git branch -D feature'), true);
  assert.equal(isIrreversibleCommand('Git Branch -D feature'), true);
  assert.equal(isIrreversibleCommand('git branch -d feature'), false);
});

const key = (overrides: Partial<GrantKey> = {}): GrantKey => ({
  owner: 'alice',
  workspace: 'ws',
  toolName: 'exec_command',
  permission: 'destructive_command',
  subject: 'rm -rf build',
  ...overrides,
});

test('a once grant allows exactly one run of exactly that operation', () => {
  const store = new PermissionStore();
  assert.equal(store.consume(key()), false, 'nothing is approved to begin with');
  store.add(key(), 'once', 300);
  assert.equal(store.consume(key({ subject: 'rm -rf src' })), false, 'a different command');
  assert.equal(store.consume(key({ owner: 'bob' })), false, 'a different caller');
  assert.equal(store.consume(key({ workspace: 'other' })), false, 'a different workspace');
  assert.equal(store.consume(key({ permission: 'network' })), false, 'a different permission');
  assert.equal(store.consume(key()), true);
  assert.equal(store.consume(key()), false, 'used up');
});

test('a session grant covers that kind of operation until it expires', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const store = new PermissionStore();
  store.add(key(), 'session', 60);
  assert.equal(store.consume(key({ subject: 'rm -rf anything-else' })), true);
  assert.equal(store.consume(key()), true, 'and it is not used up');
  assert.equal(store.consume(key({ owner: 'bob' })), false, 'still only for the caller it was given to');
  t.mock.timers.tick(61_000);
  assert.equal(store.consume(key()), false, 'expired');
});

test('a once grant expires too', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const store = new PermissionStore();
  store.add(key(), 'once', 30);
  t.mock.timers.tick(31_000);
  assert.equal(store.consume(key()), false);
});

test('whitespace differences do not change which command was approved', () => {
  assert.equal(commandSubject('  rm   -rf\tbuild \n'), 'rm -rf build');
  const store = new PermissionStore();
  store.add(key({ subject: commandSubject('rm  -rf   build') }), 'once', 300);
  assert.equal(store.consume(key({ subject: commandSubject('rm -rf build') })), true);
});

test('the approval dialog shows the command, the reason and what Yes means', () => {
  const text = dialogText({
    toolName: 'exec_command',
    permission: 'destructive_command',
    reason: 'Clean the build output',
    subject: 'Remove-Item -Recurse build',
    scope: 'once',
    ttlSeconds: 300,
    timeoutSeconds: 75,
    owner: null,
  });
  assert.match(text, /Remove-Item -Recurse build/);
  assert.match(text, /Its reason: Clean the build output/);
  assert.match(text, /Yes allows this one operation, once\./);
  assert.match(text, /no answer within 75 seconds, refuses it/);
  const session = dialogText({ toolName: 'exec_command', permission: 'destructive_command', reason: 'r', subject: 'x'.repeat(2000), scope: 'session', ttlSeconds: 600, timeoutSeconds: 30, owner: null });
  assert.match(session, /Yes allows this kind of operation for the next 10 minute\(s\)\./);
  assert.ok(session.length < 1200, 'a very long command is shortened');
});
