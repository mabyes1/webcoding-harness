import { createHash, randomBytes } from 'node:crypto';

export type GrantScope = 'once' | 'session';

export interface ApprovalRequest {
  toolName: string;
  permission: string;
  /** Why the model wants it, in its own words. */
  reason: string;
  /** What exactly would be allowed, shown to the user: for a command, the command line. */
  subject: string;
  scope: GrantScope;
  /** How long a granted permission lasts. */
  ttlSeconds: number;
  /** How long to wait for the user before treating silence as a refusal. */
  timeoutSeconds: number;
  owner: string | null;
}

/**
 * A way to put a question in front of the human at the machine.
 *
 * The server has none of its own. A platform package supplies one (a dialog, a
 * tray prompt); without one, nothing can be approved and gated operations stay refused.
 */
export interface ApprovalProvider {
  /** Short name reported to the model and in diagnostics, e.g. `windows-dialog`. */
  readonly method: string;
  /** Resolves true only when the user explicitly said yes. */
  request(request: ApprovalRequest): Promise<boolean>;
}

interface Grant {
  id: string;
  owner: string | null;
  workspace: string;
  toolName: string;
  permission: string;
  subjectDigest: string;
  scope: GrantScope;
  expiresAt: number;
}

export interface GrantKey {
  owner: string | null;
  /** Name of the workspace the grant was given in. */
  workspace: string;
  toolName: string;
  permission: string;
  /** The operation itself. A `once` grant covers exactly this and nothing else. */
  subject: string;
}

/**
 * Approvals the user has given and that have not been used up or expired.
 *
 * A `once` grant allows one specific operation one time. A `session` grant
 * allows that kind of operation, by that caller in that workspace, until it
 * expires. Grants live in memory only: a restart forgets them all.
 */
export class PermissionStore {
  private readonly grants = new Map<string, Grant>();

  add(key: GrantKey, scope: GrantScope, ttlSeconds: number): { id: string; expiresAt: Date } {
    const id = `grant_${randomBytes(18).toString('base64url')}`;
    const expiresAt = Date.now() + ttlSeconds * 1000;
    this.grants.set(id, {
      id,
      owner: key.owner,
      workspace: key.workspace,
      toolName: key.toolName,
      permission: key.permission,
      subjectDigest: digest(key.subject),
      scope,
      expiresAt,
    });
    return { id, expiresAt: new Date(expiresAt) };
  }

  /** Is this operation approved? A matching `once` grant is used up by the answer. */
  consume(key: GrantKey): boolean {
    const now = Date.now();
    for (const [id, grant] of this.grants) {
      if (grant.expiresAt <= now) this.grants.delete(id);
    }
    const subjectDigest = digest(key.subject);
    for (const [id, grant] of this.grants) {
      const applies =
        grant.owner === key.owner &&
        grant.workspace === key.workspace &&
        grant.toolName === key.toolName &&
        grant.permission === key.permission &&
        (grant.scope === 'session' || grant.subjectDigest === subjectDigest);
      if (!applies) continue;
      if (grant.scope === 'once') this.grants.delete(id);
      return true;
    }
    return false;
  }
}

function digest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The form of a command that approvals are tied to: its text with runs of whitespace collapsed. */
export function commandSubject(command: string): string {
  return command.trim().split(/\s+/).join(' ');
}

/**
 * What an approval of a command covers, and what the user is shown: the
 * command and the folder it runs in. A retry may change other arguments (how
 * long to wait, say) but not where `rm -rf build` runs.
 */
export function execSubject(command: string, folder: string): string {
  return `${commandSubject(command)}\n(in ${folder})`;
}
