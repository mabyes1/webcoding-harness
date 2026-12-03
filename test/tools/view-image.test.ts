import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { createCore } from '../../src/core/core.ts';
import { identifyImage } from '../../src/core/image.ts';
import { createMcp } from '../../src/mcp.ts';
import { post, rpcMessage, tempDir } from '../helpers.ts';

/** A valid RGB PNG of the given size, filled with one colour. */
function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x7f)]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', pixels),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function fixture(t: TestContext) {
  const root = await tempDir(t);
  const mcp = createMcp({ core: await createCore({ workspaces: [{ name: 'ws', path: root }], stateFile: null }), startedAt: new Date() });
  const call = async (args: object) => {
    const message = await rpcMessage(await post(mcp, 'tools/call', { name: 'view_image', arguments: args }));
    const content = message.result.content as any[];
    return {
      isError: message.result.isError === true,
      text: content.filter((block) => block.type === 'text').map((block) => block.text).join(''),
      images: content.filter((block) => block.type === 'image'),
      data: message.result.structuredContent,
    };
  };
  return { root, call };
}

test('an image comes back as an image block, described in a line of text', async (t) => {
  const { root, call } = await fixture(t);
  await writeFile(path.join(root, 'dot.png'), png(3, 2));
  const result = await call({ path: 'dot.png' });
  assert.equal(result.isError, false, result.text);
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].mimeType, 'image/png');
  assert.deepEqual(Buffer.from(result.images[0].data, 'base64'), png(3, 2));
  assert.match(result.text, /^dot\.png: image\/png, 3×2, \d+ bytes$/);
  assert.equal(result.data.width, 3);
  assert.equal(result.data.resized, false);
  assert.equal(result.data.data, undefined, 'the image is not repeated in the structured result');
});

test('a file that is not an image is refused', async (t) => {
  const { root, call } = await fixture(t);
  await writeFile(path.join(root, 'notes.txt'), 'hello');
  const result = await call({ path: 'notes.txt' });
  assert.equal(result.data.error.code, 'BINARY_FILE');
});

test('an image over max_bytes is refused when it may not be resized', async (t) => {
  const { root, call } = await fixture(t);
  const big = png(800, 800);
  await writeFile(path.join(root, 'big.png'), Buffer.concat([big, Buffer.alloc(4096)]));
  const result = await call({ path: 'big.png', max_bytes: 1024, auto_resize: false });
  assert.equal(result.data.error.code, 'OUTPUT_TOO_LARGE');
});

test('header sizes are read for PNG, GIF, JPEG and WebP', () => {
  assert.deepEqual(identifyImage(png(640, 480), 'a.png'), { mimeType: 'image/png', width: 640, height: 480 });
  const gif = Buffer.from('GIF89a\x40\x01\xf0\x00', 'latin1');
  assert.deepEqual(identifyImage(gif, 'a.gif'), { mimeType: 'image/gif', width: 320, height: 240 });
  // SOI, then a baseline frame header: length 17, precision 8, height 0x01e0, width 0x0280.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03, ...Array(12).fill(0)]);
  assert.deepEqual(identifyImage(jpeg, 'a.jpg'), { mimeType: 'image/jpeg', width: 640, height: 480 });
  const webp = Buffer.alloc(30);
  webp.write('RIFF', 0, 'latin1');
  webp.write('WEBPVP8X', 8, 'latin1');
  webp.writeUIntLE(1023, 24, 3);
  webp.writeUIntLE(767, 27, 3);
  assert.deepEqual(identifyImage(webp, 'a.webp'), { mimeType: 'image/webp', width: 1024, height: 768 });
  assert.deepEqual(identifyImage(Buffer.from('BM'), 'a.bmp'), { mimeType: 'image/bmp', width: null, height: null });
  assert.deepEqual(identifyImage(Buffer.from('text'), 'a.txt'), { mimeType: null, width: null, height: null });
});

test('a large image is shrunk to fit on Windows', { skip: process.platform !== 'win32' }, async (t) => {
  const { root, call } = await fixture(t);
  await writeFile(path.join(root, 'wide.png'), png(3000, 40));
  const result = await call({ path: 'wide.png' });
  assert.equal(result.isError, false, result.text);
  assert.equal(result.data.resized, true);
  assert.equal(result.data.width, 2000);
  assert.equal(result.data.original.width, 3000);
  assert.match(result.text, /resized from 3000×40/);
});


test('ChatGPT and Gemini are told that they will not see the image, other clients are not', async (t) => {
  const { root } = await fixture(t);
  await writeFile(path.join(root, 'dot.png'), png(3, 2));
  const mcp = createMcp({ core: await createCore({ workspaces: [{ name: 'ws', path: root }], stateFile: null }), startedAt: new Date() });
  const asChatGpt = await rpcMessage(await post(mcp, 'tools/call', { name: 'view_image', arguments: { path: 'dot.png' } }, { headers: { 'user-agent': 'openai-mcp/1.0.0' } }));
  const text = asChatGpt.result.content.find((block: any) => block.type === 'text').text;
  assert.match(text, /this client does not pass images from tools to the model/);
  assert.ok(asChatGpt.result.content.some((block: any) => block.type === 'image'), 'the image is still sent');
  const asGemini = await rpcMessage(await post(mcp, 'tools/call', { name: 'view_image', arguments: { path: 'dot.png' } }, { headers: { 'user-agent': 'Google' } }));
  assert.match(asGemini.result.content.find((block: any) => block.type === 'text').text, /does not pass images/, 'Gemini drops them too');
  const asOther = await rpcMessage(await post(mcp, 'tools/call', { name: 'view_image', arguments: { path: 'dot.png' } }));
  assert.doesNotMatch(asOther.result.content.find((block: any) => block.type === 'text').text, /does not pass images/);
});