import { appendFileSync, renameSync, rmSync, statSync } from 'node:fs';

/**
 * An append-only log that never grows past about twice `maxBytes`: when the
 * file passes the limit it becomes `<file>.1` (replacing the previous one) and
 * a new file starts. A server that runs for months must not fill the disk with
 * its own request log.
 */
export class RotatingLog {
  readonly file: string;
  readonly maxBytes: number;
  #size: number;

  constructor(file: string, maxBytes = 10 * 1024 * 1024) {
    this.file = file;
    this.maxBytes = maxBytes;
    this.#size = sizeOf(file);
  }

  append(line: string): void {
    const text = line.endsWith('\n') ? line : `${line}\n`;
    try {
      appendFileSync(this.file, text);
    } catch {
      // A log that cannot be written must not take the server down.
      return;
    }
    this.#size += Buffer.byteLength(text);
    if (this.#size > this.maxBytes) this.rotate();
  }

  private rotate(): void {
    const previous = `${this.file}.1`;
    try {
      rmSync(previous, { force: true });
      renameSync(this.file, previous);
      this.#size = 0;
    } catch {
      // Someone has the file open (Windows refuses the rename); try again after the next line.
      this.#size = sizeOf(this.file);
    }
  }
}

function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}
