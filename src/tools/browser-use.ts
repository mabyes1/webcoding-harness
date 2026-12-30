import { createHash } from 'node:crypto';
import * as z from 'zod/v4';
import { ToolFailure, type FailureCategory } from '../core/errors.ts';
import { defineTool, type ImageBlock, type ToolContext } from './tool.ts';

/**
 * Browser automation through the WebCoding Harness extension. The server only
 * checks the arguments and forwards them; the extension does the work in the
 * user's browser and answers with the page as text.
 */

const ACTIONS = [
  'capabilities',
  'list_tabs',
  'open_tab',
  'select_tab',
  'claim_tab',
  'release_tab',
  'close_tab',
  'show_tab',
  'inspect',
  'screenshot',
  'navigate',
  'back',
  'forward',
  'reload',
  'click',
  'hover',
  'type_text',
  'press_key',
  'scroll',
  'select_option',
  'drag',
  'wait_for',
  'sequence',
] as const;
type Action = (typeof ACTIONS)[number];

const WAIT_CONDITIONS = [
  'text_appears',
  'text_disappears',
  'element_visible',
  'element_hidden',
  'element_enabled',
  'url_contains',
  'page_loaded',
] as const;

/** Actions that touch the page: the extension refuses them on tabs that are not this caller's. */
const NAVIGATION: ReadonlySet<Action> = new Set(['navigate', 'back', 'forward', 'reload']);
/** Actions that take a point on the page, given as an element number or as x/y. */
const POINTED: ReadonlySet<Action> = new Set(['click', 'hover', 'drag']);
/** Actions whose answer includes the page afterwards, unless observe=false. */
const OBSERVING: ReadonlySet<Action> = new Set([
  'open_tab',
  'select_tab',
  'claim_tab',
  'inspect',
  'screenshot',
  'navigate',
  'back',
  'forward',
  'reload',
  'click',
  'hover',
  'type_text',
  'press_key',
  'scroll',
  'select_option',
  'drag',
  'wait_for',
  'sequence',
]);

const waitShape = z.strictObject({
  condition: z.enum(WAIT_CONDITIONS),
  value: z.string().min(1).max(2000).optional().describe('The text for text_*, the URL part for url_contains.'),
  element: z.int().min(1).optional().describe('Element number for element_* conditions.'),
  selector: z
    .string()
    .min(1)
    .max(500)
    .optional()
    .describe('CSS selector for element_* conditions, for an element that has no number yet.'),
  timeout_ms: z.int().min(100).max(60000).optional().describe('Default 5000.'),
});
type WaitFor = z.infer<typeof waitShape>;

const inputFields = {
  element: z.int().min(1).optional().describe('Element number from the latest page text.'),
  x: z.number().optional().describe('Instead of element: a point in the latest screenshot, in its pixels.'),
  y: z.number().optional(),
  to_element: z.int().min(1).optional().describe('For drag: the element to drop on.'),
  to_x: z.number().optional().describe('For drag: the point to drop on, in screenshot pixels.'),
  to_y: z.number().optional(),
  text: z.string().max(100000).optional().describe('For type_text: the text to type, literally.'),
  replace: z
    .boolean()
    .default(true)
    .describe('For type_text: replace what the field holds (true) or insert at the cursor (false).'),
  key: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('For press_key: a key or combination, e.g. Enter, Escape, Tab, ArrowDown, Control+A, Shift+Tab.'),
  button: z.enum(['left', 'right', 'middle']).default('left').describe('For click.'),
  click_count: z.int().min(1).max(3).default(1).describe('For click: 2 for a double click.'),
  scroll_x: z.number().optional().describe('For scroll: pixels to the right (negative: left).'),
  scroll_y: z.number().optional().describe('For scroll: pixels down (negative: up). Without either, one screen down.'),
  option: z
    .string()
    .max(2000)
    .optional()
    .describe('For select_option: the value or the visible text of the option to choose.'),
  wait_for: waitShape
    .optional()
    .describe('A condition to wait for: on its own with action=wait_for, or after another action.'),
};

const stepShape = z.strictObject({
  action: z.enum(['click', 'hover', 'type_text', 'press_key', 'scroll', 'select_option', 'drag', 'wait_for']),
  selector: z.string().min(1).max(500).optional().describe('Instead of element, a CSS selector matching exactly one target at this step, including newly created controls.'),
  ...inputFields,
});

const DEFAULT_WAIT_MS = 5000;

export const browserUseTool = defineTool({
  name: 'browser_use',
  title: 'Browser use',
  description:
    "Control the user's Chrome or Edge through the WebCoding Harness extension, signed in as the user. " +
    'Work in your own background tabs: open_tab creates one and later actions use it until you select_tab another; ' +
    "claim_tab takes over one of the user's tabs, only when the user asked (release_tab gives it back). " +
    'inspect returns the page as text with numbered elements, e.g. [12] button "Save"; pass element=12 to click, type_text, press_key, select_option, scroll, hover or drag. ' +
    'Numbers stay valid while that element is on the page. Each action returns the updated page (observe=false skips it). ' +
    'Use sequence with steps for known consecutive inputs on one page. Add wait_for to the step triggering an async change. ' +
    'Pass since from the last page revision to see only changed lines when possible. ' +
    'screenshot attaches an image; x/y arguments are pixels in the latest screenshot. ' +
    'wait_for waits for text, an element state or a URL, on its own or after an action. ' +
    'Password fields are never typed into: ask the user to sign in. Ask the user before buying, paying, sending messages or deleting anything.',
  input: {
    action: z.enum(ACTIONS),
    tab_id: z.int().optional().describe('The tab to act on. Defaults to the tab you used last.'),
    url: z.string().min(1).max(8192).optional().describe('For open_tab and navigate: an http(s) URL.'),
    ...inputFields,
    steps: z.array(stepShape).min(1).max(20).optional().describe('For sequence only. Same document, one wait_for per step if needed. Stops on failure, timeout or navigation.'),
    since: z.string().min(1).max(64).optional().describe('Previous page revision for a compact diff. Omit for full text.'),
    observe: z.boolean().default(true).describe('Return the page after the action.'),
    max_chars: z.int().min(500).max(200000).default(15000).describe('How much page text to return.'),
    offset: z.int().min(0).default(0).describe('Continue page text that was cut off, from this character.'),
    find: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('Only the page lines that contain this text (case-insensitive).'),
    within: z.string().min(1).max(500).optional().describe('Only the part of the page inside this CSS selector.'),
    viewport_only: z.boolean().default(false).describe('Only what is currently on screen.'),
  },
  destructive: true,
  openWorld: true,
  errorStatus: 'failed',
  async run(args, context, call): Promise<BrowserUseResult> {
    check(args);
    if (args.action === 'sequence') {
      if (!args.steps || args.wait_for) throw invalid('sequence needs steps with any wait_for inside each step.');
      for (const [index, step] of args.steps.entries()) {
        try {
          if (step.selector && (step.element !== undefined || step.action === 'wait_for')) {
            throw invalid('Use selector instead of element on an input step. Put wait selectors inside wait_for.');
          }
          check(step);
        } catch (error) {
          if (error instanceof ToolFailure) throw invalid(`Step ${index + 1}: ${error.message}`);
          throw error;
        }
      }
    } else if (args.steps) throw invalid('steps requires action=sequence.');
    const request: Record<string, unknown> = {
      ...withoutUndefined(args),
      owner: ownerOf(context),
      observe: args.observe && OBSERVING.has(args.action),
    };
    const response = await context.core.browsers.dispatch(request, {
      timeoutMs: args.steps
        ? args.steps.reduce((ms, step) => ms + timeoutFor(step.action, step.wait_for, undefined), 0)
        : timeoutFor(args.action, args.wait_for, args.url),
      signal: call.signal,
    });
    if (response.ok !== true) {
      throw failureFrom(response);
    }
    return response as unknown as BrowserUseResult;
  },
  render: renderResult,
  images(result) {
    const shot = result.screenshot;
    return shot?.data ? [{ data: shot.data, mimeType: shot.mime_type ?? 'image/jpeg' } satisfies ImageBlock] : [];
  },
  structured(result) {
    if (!result.screenshot?.data) return result;
    const { data: _data, ...screenshot } = result.screenshot;
    return { ...result, screenshot };
  },
});

type Args = {
  action: Action;
  selector?: string;
  tab_id?: number;
  url?: string;
  element?: number;
  x?: number;
  y?: number;
  to_element?: number;
  to_x?: number;
  to_y?: number;
  text?: string;
  key?: string;
  option?: string;
  wait_for?: WaitFor;
};

/** Required arguments per action, checked here so a mistake costs no round trip to the browser. */
function check(args: Args): void {
  const need = (ok: boolean, message: string) => {
    if (!ok) throw invalid(message);
  };
  const hasPoint = args.x !== undefined || args.y !== undefined;
  if (hasPoint) need(args.x !== undefined && args.y !== undefined, 'x and y go together.');
  if (args.to_x !== undefined || args.to_y !== undefined) {
    need(args.to_x !== undefined && args.to_y !== undefined, 'to_x and to_y go together.');
  }
  const hasElement = args.element !== undefined || args.selector !== undefined;
  need(!(hasPoint && hasElement), 'Give element or x/y, not both.');
  switch (args.action) {
    case 'select_tab':
    case 'claim_tab':
      need(args.tab_id !== undefined, `${args.action} needs tab_id; list_tabs shows them.`);
      break;
    case 'navigate':
      need(args.url !== undefined, 'navigate needs url.');
      break;
    case 'type_text':
      need(args.text !== undefined, 'type_text needs text.');
      need(!hasPoint, 'type_text takes element, not x/y; without element it types into the focused field.');
      break;
    case 'press_key':
      need(args.key !== undefined, 'press_key needs key, e.g. Enter or Control+A.');
      need(!hasPoint, 'press_key takes element, not x/y.');
      break;
    case 'select_option':
      need(hasElement, 'select_option needs the element number of the list.');
      need(args.option !== undefined, 'select_option needs option: the value or visible text to choose.');
      break;
    case 'wait_for':
      need(args.wait_for !== undefined, 'action=wait_for needs the wait_for argument.');
      break;
    default:
      break;
  }
  if (POINTED.has(args.action)) {
    need(hasElement || hasPoint, `${args.action} needs element, or x and y from a screenshot.`);
  }
  if (args.action === 'drag') {
    need(
      args.to_element !== undefined || args.to_x !== undefined,
      'drag needs where to drop: to_element, or to_x and to_y.',
    );
    need(!(args.to_element !== undefined && args.to_x !== undefined), 'Give to_element or to_x/to_y, not both.');
  }
  if (args.url !== undefined && (args.action === 'navigate' || args.action === 'open_tab')) {
    need(/^https?:\/\//i.test(args.url) || args.url === 'about:blank', 'url must start with http:// or https://.');
  }
  const wait = args.wait_for;
  if (wait) {
    const element = wait.condition.startsWith('element_');
    if (element) {
      need(
        (wait.element !== undefined) !== (wait.selector !== undefined),
        `${wait.condition} needs either element or selector.`,
      );
    } else if (wait.condition !== 'page_loaded') {
      need(wait.value !== undefined, `${wait.condition} needs value.`);
    }
  }
}

function invalid(message: string): ToolFailure {
  return new ToolFailure('INVALID_ARGUMENT', message, { category: 'validation' });
}

function withoutUndefined(args: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
}

/**
 * Who is asking, as the extension keeps tabs apart: a stable key per OAuth
 * client (not the client id itself) and a name for the tab group.
 */
function ownerOf(context: ToolContext): { key: string; label: string } {
  const key = createHash('sha256')
    .update(context.owner ?? 'local')
    .digest('hex')
    .slice(0, 16);
  const label = (context.caller.name ?? labelOfPlatform(context.caller.platform)).slice(0, 40);
  return { key, label };
}

function labelOfPlatform(platform: string): string {
  return { chatgpt: 'ChatGPT', gemini: 'Gemini', claude: 'Claude', local: 'Local' }[platform] ?? 'AI';
}

/**
 * Long enough for the browser to finish loading a page and to wait out the
 * condition. A screenshot gets room for the extension's own deadlines (a
 * background try, then one with the tab shown), so its clearer error arrives
 * before this one.
 */
function timeoutFor(action: Action, wait: WaitFor | undefined, url: string | undefined): number {
  const loads = NAVIGATION.has(action) || (action === 'open_tab' && url !== undefined);
  return (
    20_000 +
    (loads ? 30_000 : 0) +
    (action === 'screenshot' ? 15_000 : 0) +
    (wait ? (wait.timeout_ms ?? DEFAULT_WAIT_MS) : 0)
  );
}

const CATEGORY: Record<string, FailureCategory> = {
  INVALID_ARGUMENT: 'validation',
  NO_TAB: 'not_found',
  TAB_NOT_FOUND: 'not_found',
  ELEMENT_NOT_FOUND: 'not_found',
  OPTION_NOT_FOUND: 'not_found',
  SELECTOR_NOT_FOUND: 'not_found',
  TAB_IN_USE: 'conflict',
  TAB_NOT_YOURS: 'permission',
  USER_STOPPED: 'permission',
  PASSWORD_FIELD: 'security',
  URL_NOT_ALLOWED: 'security',
  PAGE_NOT_SCRIPTABLE: 'security',
};

function failureFrom(response: Record<string, unknown>): ToolFailure {
  const code = typeof response.error === 'string' && response.error ? response.error : 'BROWSER_ERROR';
  const message = typeof response.message === 'string' && response.message ? response.message : 'The browser action failed.';
  const details: Record<string, unknown> = {};
  if (typeof response.recovery === 'string') details.recovery = response.recovery;
  if (typeof response.input_dispatched === 'boolean') details.input_dispatched = response.input_dispatched;
  if (response.details && typeof response.details === 'object') Object.assign(details, response.details);
  return new ToolFailure(code, message, { category: CATEGORY[code] ?? 'runtime', details });
}

export interface TabRow {
  tab_id: number;
  title: string;
  url: string;
  /** `opened` (yours, in your tab group), `claimed` (the user's, lent to you), `other` (another assistant's) or null. */
  yours?: 'opened' | 'claimed' | null;
  in_use_by_other?: boolean;
  active?: boolean;
  current?: boolean;
}

interface PageView {
  activity?: number;
  revision?: string;
  since?: string;
  text: string;
  total_chars: number;
  offset: number;
  next_offset: number | null;
}

interface WaitOutcome {
  condition: string;
  met: boolean;
  elapsed_ms: number;
  detail?: string;
}

interface Screenshot {
  mime_type?: string;
  width: number;
  height: number;
  /** CSS pixels per screenshot pixel. */
  scale: number;
  data?: string;
}

export interface BrowserUseResult {
  action: string;
  message?: string;
  tab?: TabRow;
  tabs?: TabRow[];
  page?: PageView;
  steps?: { action: string; message?: string; wait?: WaitOutcome; elapsed_ms: number }[];
  completed?: boolean;
  wait?: WaitOutcome;
  screenshot?: Screenshot;
  input_dispatched?: boolean;
  browser?: string;
  extension_version?: string;
  actions?: string[];
}

function renderResult(result: BrowserUseResult): string {
  const lines: string[] = [];
  for (const [i, step] of (result.steps ?? []).entries()) {
    const wait = step.wait ? ` [${step.wait.condition} ${step.wait.met ? 'met' : 'NOT met'} after ${step.wait.elapsed_ms} ms]` : '';
    lines.push(`${i + 1}. ${step.message ?? step.action}${wait}`);
  }
  if (result.message) lines.push(result.message);
  if (result.wait) {
    const { condition, met, elapsed_ms, detail } = result.wait;
    const what = detail ? `${condition} (${detail})` : condition;
    lines.push(
      met
        ? `wait_for ${what}: met after ${elapsed_ms} ms.`
        : `⚠ wait_for ${what}: NOT met after ${elapsed_ms} ms.${result.input_dispatched ? ' The action itself was done; do not repeat it before reading the page below.' : ''}`,
    );
  }
  if (result.tabs) {
    lines.push(result.tabs.length ? `${result.tabs.length} tabs:` : 'No tabs.');
    for (const tab of result.tabs) lines.push(renderTab(tab));
  }
  if (result.screenshot) {
    const { width, height, scale } = result.screenshot;
    lines.push(
      `Screenshot ${width}×${height} attached.` +
        (scale === 1 ? '' : ` One screenshot pixel is ${round(scale)} page pixels; give x/y in screenshot pixels.`),
    );
  }
  if (result.page) {
    if (lines.length) lines.push('');
    lines.push(result.page.text);
  } else if (result.tab && !result.tabs) {
    lines.push(renderTab(result.tab));
  }
  return lines.join('\n');
}

function renderTab(tab: TabRow): string {
  const marks = [
    tab.current ? 'current' : null,
    tab.yours === 'opened' ? 'yours' : tab.yours === 'claimed' ? 'claimed by you' : null,
    tab.in_use_by_other ? "another assistant's" : null,
    tab.active ? 'in front' : null,
  ].filter(Boolean);
  return `tab_id ${tab.tab_id}${marks.length ? ` (${marks.join(', ')})` : ''}: ${tab.title || '(no title)'} — ${tab.url}`;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
