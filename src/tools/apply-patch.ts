import * as z from 'zod/v4';
import { applyPatch, type ApplyPatchResult } from '../core/apply-patch.ts';
import { openOwnerView } from '../core/core.ts';
import { ToolFailure } from '../core/errors.ts';
import { defineTool } from './tool.ts';

export const applyPatchTool = defineTool({
  name: 'apply_patch',
  title: 'Apply patch',
  description:
    'Use for direct file edits; paths use default cwd and changes are atomic. For repeated context, use unified hunk hints like @@ -120,3 +120,3 @@; exact context must still match. Set intent.',
  input: {
    patch: z.string().min(1),
    dry_run: z.boolean().default(false),
    intent: z
      .string()
      .min(1)
      .max(160)
      .describe('Short user-facing description of why this edit is being made. Shown in the activity log.'),
  },
  destructive: true,
  async run(args, context) {
    if (args.intent.trim() === '') {
      throw new ToolFailure('INVALID_ARGUMENT', 'arguments.intent must contain a user-facing description.', {
        category: 'validation',
      });
    }
    return applyPatch(args, await openOwnerView(context.core, context.owner));
  },
  render: renderApplyPatch,
});

export function renderApplyPatch(result: ApplyPatchResult): string {
  const count = result.affected_files.length;
  const head = `${result.dry_run ? 'Patch validated' : 'Patch applied'} to ${count} file${count === 1 ? '' : 's'} (+${result.additions} -${result.removals}).`;
  return result.summary ? `${head}\n${result.summary}` : head;
}
