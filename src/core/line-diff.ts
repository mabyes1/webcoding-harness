/*
 * A unified diff of two texts, line by line, as `git diff` prints it. Used
 * where there is no git: for files apply_patch changed outside a repository.
 * The edit script comes from Myers' algorithm (the one git uses by default);
 * when the two versions differ too much for that to stay cheap, the file is
 * shown as wholly replaced.
 */

type Edit = { op: ' ' | '-' | '+'; line: string };

/** Beyond this many differing lines the diff is a whole-file replacement, to bound time and memory. */
const MAX_EDIT_DISTANCE = 2000;

export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function editScript(a: readonly string[], b: readonly string[]): Edit[] {
  const n = a.length;
  const m = b.length;
  const offset = n + m + 1;
  const v = new Int32Array(2 * offset + 2);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(n + m, MAX_EDIT_DISTANCE) && found < 0; d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) {
    return [...a.map((line) => ({ op: '-' as const, line })), ...b.map((line) => ({ op: '+' as const, line }))];
  }
  // Walk back from the end through the saved rounds. trace[d] holds v for keys -d-1 .. d+1 before round d.
  const edits: Edit[] = [];
  let x = n;
  let y = m;
  for (let d = found; d >= 0; d--) {
    const saved = trace[d]!;
    const at = (key: number) => saved[key + d + 1]!;
    const k = x - y;
    const previousK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const previousX = d === 0 ? 0 : at(previousK);
    const previousY = d === 0 ? 0 : previousX - previousK;
    while (x > previousX && y > previousY) {
      edits.push({ op: ' ', line: a[x - 1]! });
      x -= 1;
      y -= 1;
    }
    if (d > 0) {
      if (x === previousX) edits.push({ op: '+', line: b[previousY]! });
      else edits.push({ op: '-', line: a[previousX]! });
    }
    x = previousX;
    y = previousY;
  }
  return edits.reverse();
}

/** The hunks of a unified diff with `context` unchanged lines around each change; empty when nothing changed. */
export function unifiedDiff(before: string | null, after: string | null, name: string, context = 3): string {
  const a = splitLines(before ?? '');
  const b = splitLines(after ?? '');
  const edits = editScript(a, b);
  if (!edits.some((edit) => edit.op !== ' ')) return '';
  // Each edit's position in the old and the new text.
  const positions: { oldLine: number; newLine: number }[] = [];
  let oldLine = 0;
  let newLine = 0;
  for (const edit of edits) {
    positions.push({ oldLine, newLine });
    if (edit.op !== '+') oldLine += 1;
    if (edit.op !== '-') newLine += 1;
  }
  const changed = edits.flatMap((edit, index) => (edit.op === ' ' ? [] : [index]));
  const hunks: [number, number][] = [];
  for (const index of changed) {
    const start = Math.max(0, index - context);
    const end = Math.min(edits.length, index + context + 1);
    const last = hunks.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else hunks.push([start, end]);
  }
  const out = [
    `diff --git a/${name} b/${name}`,
    ...(before === null ? ['new file mode 100644'] : after === null ? ['deleted file mode 100644'] : []),
    before === null ? '--- /dev/null' : `--- a/${name}`,
    after === null ? '+++ /dev/null' : `+++ b/${name}`,
  ];
  for (const [start, end] of hunks) {
    const slice = edits.slice(start, end);
    const oldCount = slice.filter((edit) => edit.op !== '+').length;
    const newCount = slice.filter((edit) => edit.op !== '-').length;
    const oldStart = oldCount === 0 ? positions[start]!.oldLine : positions[start]!.oldLine + 1;
    const newStart = newCount === 0 ? positions[start]!.newLine : positions[start]!.newLine + 1;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const edit of slice) out.push(`${edit.op}${edit.line}`);
  }
  return `${out.join('\n')}\n`;
}
