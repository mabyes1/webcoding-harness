import { ToolFailure } from './errors.ts';

/** A top-level window, as the platform helper reports it. */
export interface DesktopWindow {
  window: number;
  title: string;
  /** The program's file name, e.g. `Notepad.exe`; empty when it cannot be read. */
  app: string;
  pid: number;
  minimized: boolean;
  /** The window the person at the computer is using. */
  front: boolean;
  /** Runs with administrator rights, so this server cannot operate it. */
  elevated: boolean;
  /** A Store app that Windows has frozen, as it does when it is minimized or the screen is off. */
  asleep?: boolean;
  /** A menu, tooltip or other window without a title of its own. */
  popup: boolean;
}

export type ElementAction = 'press' | 'select' | 'set_text' | 'scroll';

/** One line of a window's text. Only controls that can do something have a number. */
export interface DesktopRow {
  n?: number | undefined;
  role: string;
  name: string;
  value?: string;
  states?: string[];
  actions?: ElementAction[];
  indent: number;
}

export interface DesktopPicture {
  width: number;
  height: number;
  mime_type: string;
  /** Base64. */
  data: string;
}

/** The program that does the work on this platform. */
export interface DesktopDriver {
  /** Goes up whenever the helper was started again: it has forgotten its element numbers. */
  readonly generation: number;
  request<T>(method: string, params: Record<string, unknown>, options: { timeoutMs: number; firstNumber: number }): Promise<T>;
  close(): void;
}

interface Shown {
  window: number;
  role: string;
  name: string;
  actions: readonly ElementAction[];
}

/** The title of this server's own approval dialog. */
export const APPROVAL_TITLE = 'WebCoding Harness - approval needed';

const BROWSERS = new Set(['chrome', 'msedge', 'firefox', 'brave', 'opera', 'vivaldi', 'arc', 'chromium', 'librewolf', 'waterfox', 'zen']);
const SECRETS = new Set([
  'consent', 'credentialuibroker', 'logonui', '1password', 'bitwarden', 'keepass', 'keepassxc', 'lastpass', 'dashlane', 'enpass', 'nordpass', 'protonpass', 'proton pass', 'winauth', 'authy desktop',
]);

const programOf = (window: Pick<DesktopWindow, 'app'>) => window.app.toLowerCase().replace(/\.exe$/, '');

/**
 * Windows a model may not read or operate.
 *
 * Above all this server's own: a model that could press Yes in the approval
 * dialog, or use the tray's menu, would be approving itself. The status page
 * has the same buttons, and it is a browser tab; browsers have browser_use,
 * which keeps the user's own tabs apart.
 */
export function offLimits(window: Pick<DesktopWindow, 'app' | 'title' | 'elevated'>): ToolFailure | null {
  const program = programOf(window);
  const refuse = (code: string, message: string, recovery: string) => new ToolFailure(code, message, { category: 'security', details: { recovery } });
  if (program === 'webcodingtray' || window.title === APPROVAL_TITLE) {
    return refuse('OWN_WINDOW', "This window belongs to WebCoding Harness. Only the user may use it.", 'Leave it to the user.');
  }
  if (BROWSERS.has(program)) {
    return refuse('USE_BROWSER_USE', 'desktop_use does not work in browsers.', 'Use browser_use for web pages.');
  }
  if (SECRETS.has(program)) {
    return refuse('WINDOW_OFF_LIMITS', 'Password managers and sign-in prompts are off limits.', 'Ask the user to do this step.');
  }
  if (window.elevated) {
    return refuse('RUNS_AS_ADMIN', 'This app runs with administrator rights, so Windows does not let desktop_use reach it.', 'Ask the user to do this step.');
  }
  return null;
}

const READ_MS = 12_000;
const SHORT_MS = 8_000;

/** The desktop as the callers see it: what each was shown, and what they may touch. */
export class Desktop {
  readonly #driver: DesktopDriver;
  readonly #shown = new Map<string | null, Map<number, Shown>>();
  /** Each window's rows as last read by anyone, to tell whether an action changed them. */
  readonly #last = new Map<number, DesktopRow[]>();
  #generation = 0;
  #highest = 0;

  constructor(driver: DesktopDriver) {
    this.#driver = driver;
  }

  async #request<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = SHORT_MS): Promise<T> {
    try {
      // Numbers go on counting after the helper was replaced, so an old number never means a new control.
      return await this.#driver.request<T>(method, params, { timeoutMs, firstNumber: this.#highest + 1 });
    } finally {
      if (this.#driver.generation !== this.#generation) {
        this.#generation = this.#driver.generation;
        this.#shown.clear();
        this.#last.clear();
      }
    }
  }

  /** All windows including popups, front to back. */
  windows(): Promise<DesktopWindow[]> {
    return this.#request('windows');
  }

  /** The window, if it is open and the caller may use it. */
  async open(window: number): Promise<DesktopWindow> {
    const found = await this.#request<DesktopWindow>('window', { window });
    const refusal = offLimits(found);
    if (refusal) throw refusal;
    return found;
  }

  async restore(window: number): Promise<DesktopWindow> {
    await this.open(window);
    return this.#request('restore', { window });
  }

  async read(owner: string | null, window: number, hidden = false): Promise<{ rows: DesktopRow[]; truncated: boolean }> {
    const { asleep, minimized } = await this.open(window);
    if (asleep && !minimized) {
      throw new ToolFailure('APP_ASLEEP', 'Windows has frozen this Store app, as it does when the screen is off, so there is nothing in its window.', {
        category: 'runtime',
        details: { recovery: 'Use another way, such as exec_command, or ask the user to turn the screen on and open the app.' },
      });
    }
    const result = await this.#request<{ rows: DesktopRow[]; truncated: boolean }>('read', { window, hidden }, READ_MS);
    this.#last.delete(window);
    this.#last.set(window, result.rows);
    if (this.#last.size > 50) this.#last.delete(this.#last.keys().next().value!);
    let shown = this.#shown.get(owner);
    if (!shown) this.#shown.set(owner, (shown = new Map()));
    for (const row of result.rows) {
      if (row.n === undefined) continue;
      this.#highest = Math.max(this.#highest, row.n);
      shown.set(row.n, { window, role: row.role, name: row.name, actions: row.actions ?? [] });
    }
    return result;
  }

  lastRead(window: number): readonly DesktopRow[] | null {
    return this.#last.get(window) ?? null;
  }

  async screenshot(window: number, limit: number): Promise<DesktopPicture> {
    await this.open(window);
    return this.#request('screenshot', { window, limit }, READ_MS);
  }

  /** What the caller was shown under this number. Numbers shown to someone else do not count. */
  element(owner: string | null, number: number): Shown {
    const shown = this.#shown.get(owner)?.get(number);
    if (!shown) {
      throw new ToolFailure('ELEMENT_NOT_FOUND', `You have not been shown an element [${number}], or its number is no longer valid.`, {
        category: 'not_found',
        details: { recovery: 'Inspect the window and use a number from that text.' },
      });
    }
    return shown;
  }

  /** `answered` is false when the app took the action but has not come back from it, as with a dialog it opened. */
  async act(owner: string | null, number: number, action: ElementAction, options: { text?: string; direction?: string } = {}): Promise<{ answered: boolean }> {
    const { window, role, name, actions } = this.element(owner, number);
    if (!actions.includes(action)) {
      throw new ToolFailure('ACTION_NOT_SUPPORTED', `Element [${number}] (${role} "${name}") cannot do ${action}.`, {
        category: 'validation',
        details: { recovery: actions.length ? `It can do: ${actions.join(', ')}.` : 'It can only be read.' },
      });
    }
    await this.open(window);
    return this.#request('act', { window, element: number, action, role, name, ...options });
  }

  close(): void {
    this.#driver.close();
  }
}
