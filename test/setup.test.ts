import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const SCRIPT = path.resolve('scripts/windows/setup.ps1');
const windowsOnly = { skip: process.platform !== 'win32' };

/** Runs `code` in Windows PowerShell with the setup script's functions defined, without running the script. */
async function withFunctions(code: string): Promise<string> {
  const command = `
    $ErrorActionPreference = 'Stop'
    $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile('${SCRIPT.replaceAll("'", "''")}', [ref]$null, [ref]$errors)
    if ($errors) { throw ($errors | Out-String) }
    $ast.FindAll({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] }, $true) | ForEach-Object { . ([scriptblock]::Create($_.Extent.Text)) }
    ${code}`;
  const encoded = Buffer.from(command, 'utf16le').toString('base64');
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-EncodedCommand', encoded]);
  return stdout.trim();
}

test('the setup script is plain ASCII, which Windows PowerShell reads the same from a file and from the web', async () => {
  assert.doesNotMatch(await readFile(SCRIPT, 'utf8'), /[^\x00-\x7f]/);
});

test('every message of setup is translated, and every translation is used', async () => {
  const script = (await readFile(SCRIPT, 'utf8')).replaceAll('\r\n', '\n');
  const words: Record<string, string> = JSON.parse(await readFile(path.resolve('scripts/windows/lang/zh-TW.json'), 'utf8'));
  const shown = [...script.matchAll(/\bT (?:'([^'\n]+)'|"([^"\n]+)")/g)].map((match) => match[1] ?? match[2]!);
  assert.deepEqual([...new Set(shown)].filter((text) => !(text in words)), [], 'missing translations');
  assert.deepEqual(Object.keys(words).filter((text) => !shown.includes(text)), [], 'translations nothing uses');
  const holes = (text: string) => (text.match(/\{\d\}/g) ?? []).sort();
  for (const [text, translation] of Object.entries(words)) assert.deepEqual(holes(translation), holes(text), text);
  // A message written past T would stay English.
  assert.doesNotMatch(script, /(Write-Host|Write-Step|throw|Read-Host) ['"](?!Node\.js |https?:)[A-Za-z ]*[a-z]{3,} [a-z]/);
});

test('setup never takes over an address that already leads somewhere else', windowsOnly, async () => {
  const check = (funnel: object) => `[string](Get-FunnelConflict ('${JSON.stringify(funnel)}' | ConvertFrom-Json) 'pc.example.ts.net' 8790)`;
  const web = (handlers: object) => ({ TCP: { 443: { HTTPS: true } }, Web: { 'pc.example.ts.net:443': { Handlers: handlers } } });
  const output = await withFunctions(
    [
      check({}),
      check(web({ '/': { Proxy: 'http://127.0.0.1:8790' } })),
      check(web({ '/': { Proxy: 'http://127.0.0.1:3000' } })),
      check(web({ '/': { Proxy: 'http://127.0.0.1:8790' }, '/blog': { Path: 'C:\\\\blog' } })),
      check({ TCP: { 443: { TCPForward: '127.0.0.1:22' } } }),
    ]
      .map((line) => `Write-Output "[$(${line})]"`)
      .join('\n'),
  );
  assert.deepEqual(output.split(/\r?\n/), [
    '[]',
    '[]',
    '[https://pc.example.ts.net/ already leads to http://127.0.0.1:3000.]',
    '[https://pc.example.ts.net/blog already leads to something else.]',
    '[Tailscale already uses port 443 of pc.example.ts.net for something else.]',
  ]);
});

test('setup refuses the folders the server would refuse', windowsOnly, async () => {
  const folders = ['D:\\', 'd:', 'all=D:\\', '\\\\server\\share', 'src', '$env:USERPROFILE', '$env:USERPROFILE\\', 'D:\\src', 'app=D:\\src\\', '$env:USERPROFILE\\WebCoding'];
  const output = await withFunctions(`
    function T([string]$Text) { $Text }
    foreach ($folder in ${folders.map((folder) => `"${folder}"`).join(', ')}) { [bool](Get-FolderProblem $folder) }`);
  assert.deepEqual(output.split(/\r?\n/), [...Array(7).fill('True'), ...Array(3).fill('False')]);
});

test('setup makes a password the server accepts, a new one each time', windowsOnly, async () => {
  const [first, second] = (await withFunctions('New-Password; New-Password')).split(/\r?\n/);
  assert.match(first!, /^[a-z2-9]{5}(-[a-z2-9]{5}){3}$/);
  assert.notEqual(first, second);
});
