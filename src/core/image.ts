import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ToolFailure } from './errors.ts';
import type { ResolvedPath } from './workspace.ts';

export const IMAGE_RESIZE_MAX_DIMENSION = 2000;
export const VIEW_IMAGE_DEFAULT_MAX_BYTES = 5_242_880;
export const VIEW_IMAGE_MAX_BYTES = 10_485_760;

export interface ImageInfo {
  mimeType: string | null;
  width: number | null;
  height: number | null;
}

export interface ViewImageArgs {
  path: string;
  max_bytes: number;
  max_width: number;
  max_height: number;
  auto_resize: boolean;
}

export interface ViewImageResult {
  path: string;
  mime_type: string;
  bytes: number;
  width: number | null;
  height: number | null;
  resized: boolean;
  original: { bytes: number; width: number | null; height: number | null; mime_type: string };
  warnings: string[];
  /** Base64; sent as an image block, not as structured content. */
  data: string;
}

/** Shrinks an image to fit; null when this platform cannot. Replaceable in tests. */
export type ImageResizer = (
  data: Buffer,
  mimeType: string,
  limits: { maxWidth: number; maxHeight: number; maxBytes: number },
) => Promise<{ data: Buffer; mimeType: string } | null>;

export async function viewImage(
  args: ViewImageArgs,
  resolveExisting: (rawPath: string) => Promise<ResolvedPath>,
  resize: ImageResizer = resizeImage,
): Promise<ViewImageResult> {
  const resolved = await resolveExisting(args.path);
  let data: Buffer = await readFile(resolved.path);
  let info = identifyImage(data, resolved.path);
  if (info.mimeType === null) {
    throw new ToolFailure('BINARY_FILE', 'File is not a supported image.', { category: 'validation' });
  }
  const original = { bytes: data.length, width: info.width, height: info.height, mime_type: info.mimeType };
  const warnings: string[] = [];
  let resized = false;
  const tooBig =
    data.length > args.max_bytes ||
    (info.width !== null && info.width > args.max_width) ||
    (info.height !== null && info.height > args.max_height);
  if (args.auto_resize && tooBig) {
    const smaller = await resize(data, info.mimeType, {
      maxWidth: args.max_width,
      maxHeight: args.max_height,
      maxBytes: args.max_bytes,
    }).catch(() => null);
    if (smaller) {
      data = smaller.data;
      info = identifyImage(data, resolved.path);
      info.mimeType ??= smaller.mimeType;
      resized = true;
    } else {
      warnings.push(
        process.platform === 'win32'
          ? 'auto_resize requested but this image could not be resized'
          : 'auto_resize requested but resizing is only available on Windows',
      );
    }
  }
  if (data.length > args.max_bytes) {
    throw new ToolFailure('OUTPUT_TOO_LARGE', 'Image exceeds max_bytes.', {
      category: 'validation',
      details: { bytes: data.length, max_bytes: args.max_bytes, resize_attempted: args.auto_resize, warnings },
    });
  }
  return {
    path: resolved.display,
    mime_type: info.mimeType!,
    bytes: data.length,
    width: info.width,
    height: info.height,
    resized,
    original,
    warnings,
    data: data.toString('base64'),
  };
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  '.bmp': 'image/bmp',
  '.ico': 'image/vnd.microsoft.icon',
  '.svg': 'image/svg+xml',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
};

/** The type and size from the file's own header; other image types are recognized by extension only. */
export function identifyImage(data: Buffer, fileName: string): ImageInfo {
  if (data.length >= 24 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mimeType: 'image/png', width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  const head = data.subarray(0, 6).toString('latin1');
  if ((head === 'GIF87a' || head === 'GIF89a') && data.length >= 10) {
    return { mimeType: 'image/gif', width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
  }
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xd8) {
    return { mimeType: 'image/jpeg', ...jpegSize(data) };
  }
  if (data.length >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') {
    return { mimeType: 'image/webp', ...webpSize(data) };
  }
  const byName = IMAGE_EXTENSIONS[path.extname(fileName).toLowerCase()];
  return { mimeType: byName ?? null, width: null, height: null };
}

const JPEG_FRAME_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpegSize(data: Buffer): { width: number | null; height: number | null } {
  let index = 2;
  while (index + 9 < data.length) {
    while (index < data.length && data[index] === 0xff) index += 1;
    if (index >= data.length) break;
    const marker = data[index]!;
    index += 1;
    if (marker === 0xd8 || marker === 0xd9) continue;
    if (marker === 0xda || index + 2 > data.length) break;
    const length = data.readUInt16BE(index);
    if (length < 2 || index + length > data.length) break;
    if (JPEG_FRAME_MARKERS.has(marker) && length >= 7) {
      return { height: data.readUInt16BE(index + 3), width: data.readUInt16BE(index + 5) };
    }
    index += length;
  }
  return { width: null, height: null };
}

function webpSize(data: Buffer): { width: number | null; height: number | null } {
  if (data.length < 30) return { width: null, height: null };
  const chunk = data.subarray(12, 16).toString('latin1');
  if (chunk === 'VP8X') {
    return { width: data.readUIntLE(24, 3) + 1, height: data.readUIntLE(27, 3) + 1 };
  }
  if (chunk === 'VP8 ' && data[23] === 0x9d && data[24] === 0x01 && data[25] === 0x2a) {
    return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L' && data[20] === 0x2f) {
    const bits = data.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  return { width: null, height: null };
}

/*
 * Windows ships an image library (System.Drawing) that Windows PowerShell can
 * use, so no package is needed there. It reads PNG, JPEG, GIF, BMP and TIFF,
 * not WebP. Elsewhere images are sent as they are, with a warning.
 */
const RESIZE_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$image = [System.Drawing.Image]::FromFile($env:WCH_IMAGE_IN)
try {
  $scale = [Math]::Min(1.0, [Math]::Min([double]$env:WCH_IMAGE_W / $image.Width, [double]$env:WCH_IMAGE_H / $image.Height))
  $width = [Math]::Max(1, [int][Math]::Round($image.Width * $scale))
  $height = [Math]::Max(1, [int][Math]::Round($image.Height * $scale))
  $bitmap = New-Object System.Drawing.Bitmap $width, $height
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  if ($env:WCH_IMAGE_FORMAT -eq 'jpeg') { $graphics.Clear([System.Drawing.Color]::White) }
  $graphics.DrawImage($image, 0, 0, $width, $height)
  $graphics.Dispose()
  if ($env:WCH_IMAGE_FORMAT -eq 'jpeg') {
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
    $parameters = New-Object System.Drawing.Imaging.EncoderParameters 1
    $parameters.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]$env:WCH_IMAGE_QUALITY)
    $bitmap.Save($env:WCH_IMAGE_OUT, $codec, $parameters)
  } else {
    $bitmap.Save($env:WCH_IMAGE_OUT, [System.Drawing.Imaging.ImageFormat]::Png)
  }
  $bitmap.Dispose()
} finally { $image.Dispose() }
`;

const RESIZABLE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/bmp', 'image/tiff']);

export const resizeImage: ImageResizer = async (data, mimeType, limits) => {
  if (process.platform !== 'win32' || !RESIZABLE.has(mimeType)) return null;
  const folder = await mkdtemp(path.join(os.tmpdir(), 'wch-image-'));
  try {
    const input = path.join(folder, 'in');
    await writeFile(input, data);
    // Photos stay JPEG; anything else is drawn as PNG first, and as JPEG if that is still too large.
    const attempts: { format: 'png' | 'jpeg'; quality: number }[] =
      mimeType === 'image/jpeg'
        ? [85, 75, 65, 55].map((quality) => ({ format: 'jpeg' as const, quality }))
        : [{ format: 'png', quality: 0 }, ...[85, 70].map((quality) => ({ format: 'jpeg' as const, quality }))];
    let last: { data: Buffer; mimeType: string } | null = null;
    for (const attempt of attempts) {
      const output = path.join(folder, `out.${attempt.format}`);
      await runPowerShell(RESIZE_SCRIPT, {
        WCH_IMAGE_IN: input,
        WCH_IMAGE_OUT: output,
        WCH_IMAGE_W: String(limits.maxWidth),
        WCH_IMAGE_H: String(limits.maxHeight),
        WCH_IMAGE_FORMAT: attempt.format,
        WCH_IMAGE_QUALITY: String(attempt.quality),
      });
      last = { data: await readFile(output), mimeType: `image/${attempt.format}` };
      if (last.data.length <= limits.maxBytes) break;
    }
    return last;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
};

function runPowerShell(script: string, env: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
    );
    let errors = '';
    child.stderr.on('data', (chunk) => (errors += String(chunk)));
    const timer = setTimeout(() => child.kill(), 30_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(errors.trim() || `powershell exited with ${code}`));
    });
  });
}
