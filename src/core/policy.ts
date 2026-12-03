/**
 * Which commands need the user's approval in trusted mode.
 *
 * Everyday work runs freely. Only operations that cannot be undone are held
 * back: deleting a tree, wiping a disk, rewriting or discarding git history.
 * This reads the text of the command, so it catches the plain spellings a
 * model normally writes. It is a seat belt against mistakes, not a wall: a
 * command built to hide what it does will get past it.
 */

const START = String.raw`(^|[\s;&|(])`;
/** Anything up to the end of this command: stops at `;`, `&`, `|` and newline. */
const REST = String.raw`[^;&|\n]*`;

/** `rm -r`, `find -delete`, `mkfs`. */
const POSIX_DESTRUCTIVE = new RegExp(
  START +
    String.raw`(?:mkfs(?:\.[\w-]+)?\b` +
    String.raw`|find\b${REST}\s-delete\b` +
    String.raw`|rm\b${REST}\s(?:-[dfirv]*r[dfirv]*|--recursive)(?=\s|$))`,
  'i',
);

/** `Remove-Item -Recurse`, `del /s`, `rd /s`, `format c:`, disk tools, `reg delete`. */
const WINDOWS_DESTRUCTIVE = new RegExp(
  START +
    '(?:' +
    String.raw`(?:remove-item|ri|rm|del|erase|rd|rmdir)\b${REST}\s-r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?\b` +
    String.raw`|(?:del|erase)\b${REST}\s/s\b` +
    String.raw`|(?:rd|rmdir)\b${REST}\s/s\b` +
    String.raw`|format(?:\.com)?\s+[a-z]:` +
    String.raw`|(?:clear-disk|remove-partition|diskpart)\b` +
    String.raw`|reg(?:\.exe)?\s+delete\b` +
    ')',
  'i',
);

/** Force pushes and remote deletions, discarding local changes, rewriting history. */
const GIT_IRREVERSIBLE = new RegExp(
  START +
    String.raw`git\b${REST}\b(?:` +
    String.raw`push\b${REST}(?:\s--force(?:-with-lease)?(?:=\S+)?(?=\s|$)|\s-[a-z]*f[a-z]*(?=\s|$)|\s--delete\b|\s-d(?=\s|$)|\s\+\S|\s:\S)` +
    String.raw`|stash\s+(?:drop|clear)\b` +
    String.raw`|(?:checkout|restore)\b${REST}(?:\s-f(?=\s|$)|\s--force\b|\s--\s+\.)` +
    String.raw`|reset\s+--hard\b` +
    String.raw`|clean\s+-[a-z]*f[a-z]*(?=\s|$)` +
    String.raw`|filter-(?:branch|repo)\b` +
    ')',
  'i',
);

/**
 * `git branch -D` force-deletes; `git branch -d` only deletes what is merged.
 * The flag's case is the whole difference, so this one is matched case-sensitively.
 */
const GIT_BRANCH_FORCE_DELETE = new RegExp(START + String.raw`[gG][iI][tT]\b${REST}\b[bB][rR][aA][nN][cC][hH]\b${REST}\s-D(?=\s|$)`);

export function isIrreversibleCommand(command: string): boolean {
  return (
    POSIX_DESTRUCTIVE.test(command) ||
    WINDOWS_DESTRUCTIVE.test(command) ||
    GIT_IRREVERSIBLE.test(command) ||
    GIT_BRANCH_FORCE_DELETE.test(command)
  );
}
