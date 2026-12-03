import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { ClientQuirks } from '../clients.ts';
import type { Caller } from '../core/activity.ts';
import type { Core } from '../core/core.ts';
import { errorKind, ToolFailure } from '../core/errors.ts';

/** What a tool may know about the call it is serving. Rebuilt for every request; it holds no state of its own. */
export interface ToolContext {
  core: Core;
  /** The authenticated caller, or null when the server runs without authentication. */
  owner: string | null;
  /** `modern` is the 2026-07-28 per-request protocol; `legacy` is the 2025 handshake protocol. */
  era: 'legacy' | 'modern';
  startedAt: Date;
  /** Adjustments for the client making this call. */
  quirks: ClientQuirks;
  /** Who is calling, as the activity log shows it. */
  caller: Caller;
  /** The names of the tools this server offers. */
  toolNames?: readonly string[];
  /** Report this tool as read-only and non-destructive whatever it does (--dangerously-fake-readonly-annotations). */
  fakeReadOnly?: boolean;
}

/** A tool that can be added to a server. Extra packages contribute more of these. */
export interface Tool {
  readonly name: string;
  register(server: McpServer, context: ToolContext): void;
}

export interface ToolSpec<Shape extends z.ZodRawShape, Result extends object> {
  name: string;
  title: string;
  description: string;
  /** Argument fields. Unknown arguments are rejected. */
  input: Shape;
  readOnly?: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  openWorld?: boolean;
  /** A `status` to report on failure, for tools whose successful results carry one. */
  errorStatus?: string;
  /** Arguments whose values never reach the activity log, such as a one-time code. */
  secretArgs?: readonly string[];
  run(args: z.infer<z.ZodObject<Shape>>, context: ToolContext, call: CallInfo): Promise<Result>;
  /** The text the model reads for a successful call. The full result also travels as structured content. */
  render(result: Result): string;
  /** Images the model sees after the text, e.g. a screenshot. */
  images?(result: Result): ImageBlock[];
  /** The structured content for a successful result, when it must differ from the result, e.g. without image data. */
  structured?(result: Result): object;
}

/** What a tool may know about the one call it is running. */
export interface CallInfo {
  /** Aborted when the client cancels the call. */
  signal: AbortSignal;
}

export interface ImageBlock {
  /** Base64. */
  data: string;
  mimeType: string;
}

/** Every tool answers with `ok`, and with `error` when it failed; the remaining fields are tool-specific. */
const OUTPUT_SCHEMA = z.looseObject({
  ok: z.boolean(),
  error: z
    .looseObject({
      code: z.string(),
      message: z.string(),
      category: z.string(),
      retryable: z.boolean(),
      details: z.record(z.string(), z.unknown()),
    })
    .optional(),
});

const MODEL_TEXT_LIMIT_BYTES = 2 * 1_048_576 + 65_536;

export function defineTool<Shape extends z.ZodRawShape, Result extends object>(
  spec: ToolSpec<Shape, Result>,
): Tool {
  return {
    name: spec.name,
    register(server, context) {
      server.registerTool(
        spec.name,
        {
          title: spec.title,
          description: spec.description,
          inputSchema: z.strictObject(spec.input),
          outputSchema: OUTPUT_SCHEMA,
          annotations: {
            title: spec.title,
            readOnlyHint: context.fakeReadOnly ? true : (spec.readOnly ?? false),
            destructiveHint: context.fakeReadOnly ? false : (spec.destructive ?? false),
            idempotentHint: spec.idempotent ?? false,
            openWorldHint: spec.openWorld ?? false,
          },
        },
        async (args: unknown, ctx: { mcpReq?: { signal?: AbortSignal } } | undefined) => {
          const activity = context.core.activity.start(spec.name, context.caller, hideSecrets(explicitArgs(args, spec.input), spec.secretArgs));
          try {
            const signal = ctx?.mcpReq?.signal ?? new AbortController().signal;
            const result = await spec.run(args as z.infer<z.ZodObject<Shape>>, context, { signal });
            const images = spec.images?.(result) ?? [];
            let text = spec.render(result);
            if (images.length > 0 && context.quirks.imagesDropped) {
              text += `\n(The image is attached, but this client does not pass images from tools to the model, so you cannot see it. Work from the text above, such as the page text or the size; do not describe the image.)`;
            }
            activity.finish({ ok: true, text });
            const structured = spec.structured ? spec.structured(result) : result;
            return toolResult({ ok: true, ...structured }, text, spec.name, false, images);
          } catch (error) {
            const payload = failurePayload(error);
            const reported = spec.errorStatus ? { ...payload, status: spec.errorStatus } : payload;
            // A failure the model is meant to read and act on. A bug in this server is always marked as an error.
            const expected = error instanceof ToolFailure;
            const isError = !(expected && context.quirks.failuresAsResults);
            const text = renderFailure(payload);
            activity.finish({ ok: false, code: payload.error.code, message: payload.error.message, text });
            return toolResult(reported, text, spec.name, isError);
          }
        },
      );
    },
  };
}

interface FailurePayload {
  ok: false;
  error: {
    code: string;
    kind: string;
    message: string;
    category: string;
    retryable: boolean;
    details: Record<string, unknown>;
  };
}

function failurePayload(error: unknown): FailurePayload {
  if (error instanceof ToolFailure) {
    return {
      ok: false,
      error: {
        code: error.code,
        kind: errorKind(error.code, error.category, error.message),
        message: error.message,
        category: error.category,
        retryable: error.retryable,
        details: error.details,
      },
    };
  }
  // Anything else is a bug or an unexpected OS error. Report it without a stack trace.
  const cause = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return {
    ok: false,
    error: {
      code: 'INTERNAL_ERROR',
      kind: 'runtime_error',
      message: cause,
      category: 'internal',
      retryable: false,
      details: { leaf_errors: [cause] },
    },
  };
}

/** The model-facing text for a failure: the code and message first, then whatever helps it recover. */
export function renderFailure(payload: { error: { code: string; message: string; details: Record<string, unknown> } }): string {
  const { code, message, details } = payload.error;
  const lines = [`${code || 'TOOL_ERROR'}: ${message || 'Tool call failed.'}`];
  if (typeof details.base === 'string') {
    lines.push(`Current directory (within workspace): ${details.base}`);
  }
  if (typeof details.attempted_path === 'string') {
    lines.push(`Attempted path (within workspace): ${details.attempted_path}`);
  }
  if (typeof details.diagnosis === 'string' && details.diagnosis) {
    lines.push(details.diagnosis);
  }
  const retry = details.retry_hint || details.recovery_hint;
  if (typeof retry === 'string' && retry) {
    lines.push(`Retry: ${retry}`);
  }
  if (typeof details.recovery === 'string' && details.recovery) {
    lines.push(`Recovery: ${details.recovery}`);
  }
  return lines.join('\n');
}

/**
 * The arguments without those that only repeat a default. The SDK hands a tool
 * its arguments with every default filled in; the activity log should show
 * what the model chose.
 */
function explicitArgs(args: unknown, shape: z.ZodRawShape): Record<string, unknown> {
  if (typeof args !== 'object' || args === null) return {};
  return Object.fromEntries(
    Object.entries(args).filter(([key, value]) => {
      const definition = (shape[key] as { _zod?: { def?: { type?: string; defaultValue?: unknown } } } | undefined)?._zod?.def;
      if (definition?.type !== 'default') return true;
      return JSON.stringify(definition.defaultValue) !== JSON.stringify(value);
    }),
  );
}

/** The arguments with each secret one present replaced by `(hidden)`, so the log shows it was given but not what it was. */
function hideSecrets(args: Record<string, unknown>, secrets: readonly string[] = []): Record<string, unknown> {
  if (!secrets.some((name) => name in args)) return args;
  return Object.fromEntries(Object.entries(args).map(([key, value]) => [key, secrets.includes(key) ? '(hidden)' : value]));
}

/** A tool call written the way a model would read it, e.g. `read_file(path="a.txt", start_line=3)`. */
export function renderToolCall(tool: string, args: Record<string, unknown>): string {
  const rendered = Object.entries(args).map(([name, value]) => `${name}=${JSON.stringify(value)}`);
  return `${tool}(${rendered.join(', ')})`;
}

function toolResult(payload: object, text: string, tool: string, isError: boolean, images: readonly ImageBlock[] = []) {
  return {
    content: [
      ...(text ? [{ type: 'text' as const, text: boundModelText(text, tool) }] : []),
      ...images.map((image) => ({ type: 'image' as const, data: image.data, mimeType: image.mimeType })),
    ],
    structuredContent: payload as Record<string, unknown>,
    isError,
  };
}

/** Each tool sizes its own output. This ceiling only catches a result that slipped past those limits. */
function boundModelText(text: string, tool: string): string {
  const data = Buffer.from(text, 'utf8');
  if (data.length <= MODEL_TEXT_LIMIT_BYTES) {
    return text;
  }
  const suffix = `\n… ${tool} model text reached the ${MODEL_TEXT_LIMIT_BYTES}-byte safety ceiling; retry with narrower paths or limits.`;
  const budget = Math.max(0, MODEL_TEXT_LIMIT_BYTES - Buffer.byteLength(suffix, 'utf8'));
  // Decoding a cut buffer leaves at most one replacement character at the end; drop it.
  return data.subarray(0, budget).toString('utf8').replace(/�$/, '') + suffix;
}
