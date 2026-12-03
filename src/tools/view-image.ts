import * as z from 'zod/v4';
import { openOwnerView } from '../core/core.ts';
import {
  IMAGE_RESIZE_MAX_DIMENSION,
  VIEW_IMAGE_DEFAULT_MAX_BYTES,
  VIEW_IMAGE_MAX_BYTES,
  viewImage,
  type ViewImageResult,
} from '../core/image.ts';
import { defineTool } from './tool.ts';

export const viewImageTool = defineTool({
  name: 'view_image',
  title: 'View image',
  description: 'Use to visually inspect an image file from the workspace rather than reading its binary bytes.',
  input: {
    path: z.string().min(1),
    max_bytes: z.int().min(1024).max(VIEW_IMAGE_MAX_BYTES).default(VIEW_IMAGE_DEFAULT_MAX_BYTES),
    max_width: z.int().min(1).max(10000).default(IMAGE_RESIZE_MAX_DIMENSION),
    max_height: z.int().min(1).max(10000).default(IMAGE_RESIZE_MAX_DIMENSION),
    auto_resize: z.boolean().default(true),
  },
  readOnly: true,
  idempotent: true,
  async run(args, context) {
    const view = await openOwnerView(context.core, context.owner);
    return viewImage(args, view.resolveExisting);
  },
  render: renderViewImage,
  images: (result) => [{ data: result.data, mimeType: result.mime_type }],
  structured: ({ data: _data, ...rest }) => rest,
});

export function renderViewImage(result: ViewImageResult): string {
  const size = (width: number | null, height: number | null) => (width && height ? `${width}×${height}` : 'size unknown');
  let text = `${result.path}: ${result.mime_type}, ${size(result.width, result.height)}, ${result.bytes} bytes`;
  if (result.resized) {
    text += ` (resized from ${size(result.original.width, result.original.height)}, ${result.original.bytes} bytes)`;
  }
  for (const warning of result.warnings) text += `\nWarning: ${warning}`;
  return text;
}
