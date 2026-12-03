import * as z from 'zod/v4';
import type { HelpReason } from '../core/human-help.ts';
import { defineTool } from './tool.ts';

const REASONS = [
  'permission_blocked',
  'gui_required',
  'physical_action',
  'faster_by_human',
  'need_information',
  'need_decision',
  'other',
] as const satisfies readonly HelpReason[];

export interface HumanHelpResult {
  status: 'human_completed' | 'human_declined' | 'human_unavailable' | 'human_action_required';
  /** `desktop_qa`: a window on the owner's desktop (and the status page); `web_qa`: the status page only; `chat`: the model must ask in its reply. */
  delivery: 'desktop_qa' | 'web_qa' | 'chat';
  reason: HelpReason;
  request: string;
  expected_result?: string;
  return_to_agent?: string;
  answer?: string;
  outcome?: string;
  waited_seconds?: number;
  agent_action: 'resume_from_human_result' | 'continue_best_effort' | 'wait_for_human' | 'ask_user_visibly';
  agent_guidance?: string;
  visibility?: 'must_surface_to_user';
}

/**
 * Asks the person who owns the server for one small step. The question shows
 * on the status page (and the tray icon announces it); the call waits for the
 * answer. With no status page, or with `delivery: chat_only`, the model is told
 * to ask in its own reply instead, since tool calls are invisible to the user.
 */
export const humanHelpTool = defineTool({
  name: 'human_help_me',
  title: 'Human help me',
  description:
    'Ask the human for a small step when human execution is clearly faster, simpler, safer, or more reliable than continuing with agent tools. Compare human effort against agent cost in time, tokens, tool calls, complexity, and risk. This is an efficiency tradeoff, not a last resort. Give complete actionable steps, the expected result, and what the human should return.',
  input: {
    reason: z.enum(REASONS),
    request: z.string().min(1).max(4000),
    expected_result: z.string().max(4000).optional(),
    return_to_agent: z.string().max(4000).optional(),
    mode: z.enum(['prefer_human', 'blocking']).default('prefer_human'),
    fallback: z.enum(['continue_best_effort', 'wait_for_human']).default('continue_best_effort'),
    delivery: z.enum(['auto', 'desktop_only', 'chat_only']).default('auto'),
    timeout_seconds: z.int().min(5).max(300).default(60),
  },
  readOnly: true,
  async run(args, context, call): Promise<HumanHelpResult> {
    const base = {
      reason: args.reason,
      request: args.request,
      ...(args.expected_result ? { expected_result: args.expected_result } : {}),
      ...(args.return_to_agent ? { return_to_agent: args.return_to_agent } : {}),
    };
    const desktop = context.core.help.desktopAvailable();
    // desktop_only with no tray running is a chat handoff, as in the reference.
    if (args.delivery === 'chat_only' || !context.core.help.reachable || (args.delivery === 'desktop_only' && !desktop)) {
      return {
        status: 'human_action_required',
        delivery: 'chat',
        visibility: 'must_surface_to_user',
        ...base,
        agent_action: 'ask_user_visibly',
        agent_guidance:
          "Immediately show this exact small request in the assistant's visible reply; never assume MCP tool calls/results are visible to the human." +
          (args.fallback === 'continue_best_effort' ? ' Tell them they may skip it and ask you to continue.' : ''),
      };
    }
    const started = Date.now();
    const answer = await context.core.help.ask(
      {
        caller: context.caller,
        reason: args.reason,
        request: args.request,
        expected_result: args.expected_result ?? '',
        return_to_agent: args.return_to_agent ?? '',
        mode: args.mode,
      },
      args.timeout_seconds * 1000,
      call.signal,
    );
    const waited_seconds = Math.round((Date.now() - started) / 1000);
    const delivery = answer.via === 'desktop' || (answer.via === undefined && desktop) ? 'desktop_qa' : 'web_qa';
    if (answer.outcome === 'done') {
      return {
        status: 'human_completed',
        delivery,
        ...base,
        answer: answer.answer,
        outcome: answer.outcome,
        waited_seconds,
        agent_action: 'resume_from_human_result',
      };
    }
    return {
      status: answer.outcome === 'skip' ? 'human_declined' : 'human_unavailable',
      delivery,
      ...base,
      answer: answer.answer,
      outcome: answer.outcome,
      waited_seconds,
      agent_action: args.fallback,
      agent_guidance:
        args.fallback === 'continue_best_effort'
          ? 'The human skipped or did not answer. Continue with the best safe agent path; do not repeat the same human request immediately.'
          : 'The human did not complete this blocking step. Stop this branch until they explicitly return to it.',
    };
  },
  render: renderHumanHelp,
});

export function renderHumanHelp(result: HumanHelpResult): string {
  switch (result.status) {
    case 'human_completed':
      return result.answer
        ? `The human did it (after ${result.waited_seconds} s) and replied:\n${result.answer}`
        : `The human marked it done (after ${result.waited_seconds} s) without a reply.`;
    case 'human_declined':
      return `The human skipped this request.\n${result.agent_guidance}`;
    case 'human_unavailable':
      return `Nobody answered on the status page within ${result.waited_seconds} s.\n${result.agent_guidance}`;
    case 'human_action_required': {
      const lines = [
        'The human has not seen this yet: ask them in your reply, in their language.',
        `Request: ${result.request}`,
      ];
      if (result.expected_result) lines.push(`Expected result: ${result.expected_result}`);
      if (result.return_to_agent) lines.push(`What they should tell you: ${result.return_to_agent}`);
      if (result.agent_guidance) lines.push(result.agent_guidance);
      return lines.join('\n');
    }
  }
}
