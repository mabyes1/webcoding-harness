import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { RotatingLog } from '../src/log-file.ts';
import { tempDir } from './helpers.ts';

test('the request log moves to .1 past its limit, so it never grows past about twice the limit', async (t) => {
  const file = path.join(await tempDir(t), 'requests.jsonl');
  const log = new RotatingLog(file, 1000);
  for (let i = 0; i < 100; i++) log.append(JSON.stringify({ i, filler: 'x'.repeat(40) }));
  const current = statSync(file).size;
  const previous = statSync(`${file}.1`).size;
  assert.ok(current <= 1000, `current file ${current} bytes`);
  assert.ok(previous > 1000 && previous < 1100, `previous file ${previous} bytes`);
  const last = readFileSync(file, 'utf8').trim().split('\n').at(-1)!;
  assert.equal(JSON.parse(last).i, 99, 'the newest line is in the current file');
});

test('a log that already has content counts it, and a fresh log needs no file', async (t) => {
  const folder = await tempDir(t);
  const file = path.join(folder, 'requests.jsonl');
  writeFileSync(file, 'x'.repeat(995));
  const log = new RotatingLog(file, 1000);
  log.append('{"one":1}');
  assert.equal(readFileSync(`${file}.1`, 'utf8').length, 1005, 'the old content went to .1 together with the line that passed the limit');
  log.append('{"two":2}');
  assert.equal(readFileSync(file, 'utf8'), '{"two":2}\n');
});
