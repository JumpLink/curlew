/** What the composer holds besides the text: the files picked to go with the message. Pure. */

/** One file waiting in the composer. `temporary` files are ours (a pasted picture) and go when they do. */
export interface PickedFile {
  path: string;
  name: string;
  size: number;
  temporary: boolean;
  /** A recorded voice note, with its length in milliseconds: sent as a voice message. */
  voiceMs?: number;
  /** What the file shows, in the person's words; goes along where the network carries it. */
  description?: string;
}

/** One message carries at most this many files; the backends enforce their own, lower, limits again. */
export const MAX_PICKED_FILES = 10;

/** `current` plus `incoming`, a path only once, up to the limit; `skipped` counts what did not fit. */
export function mergePicked(
  current: readonly PickedFile[],
  incoming: readonly PickedFile[],
  max = MAX_PICKED_FILES,
): { files: PickedFile[]; skipped: number } {
  const files = [...current];
  let skipped = 0;
  for (const file of incoming) {
    if (files.some((f) => f.path === file.path)) continue;
    if (files.length >= max) {
      skipped++;
      continue;
    }
    files.push(file);
  }
  return { files, skipped };
}

/** A sortable local timestamp for generated file names: `2026-11-18-142530`. */
export function fileStamp(at: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
}

/** The name a pasted picture is saved under: sortable, no characters a file manager dislikes. */
export function pastedImageName(at: Date): string {
  return `pasted-image-${fileStamp(at)}.png`;
}

/** The file names, as the local copy of a message without text shows them. */
export function pickedNames(files: readonly PickedFile[]): string {
  return files.map((f) => f.name).join(', ');
}

/** What the clipboard holds that a paste into the entry could attach. */
export interface ClipboardHolds {
  files: boolean;
  picture: boolean;
  text: boolean;
}

/**
 * What a paste attaches. Copied files win: in the file manager a copy also offers the paths as
 * text, and attaching is what the person meant. A picture alone is attached; a picture next to
 * text (a copy from a web page) stays a text paste, which is what a paste into a text field means.
 */
export function pasteKind(held: ClipboardHolds): 'files' | 'picture' | null {
  if (held.files) return 'files';
  return held.picture && !held.text ? 'picture' : null;
}

/** The descriptions of the files that have one, by path; undefined when there is nothing to send. */
export function descriptionsOf(files: readonly PickedFile[]): Record<string, string> | undefined {
  const described = files.flatMap((f) => (f.description ? [[f.path, f.description] as const] : []));
  return described.length > 0 ? Object.fromEntries(described) : undefined;
}

const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp|bmp|tiff?|svg|avif|heic)$/i;

/** Whether a chip may show the file as a thumbnail instead of a type icon. */
export function isImageName(name: string): boolean {
  return IMAGE_EXTENSION.test(name);
}

/** How long a send waits for a picture that is still being read, in milliseconds. */
export const PASTE_HOLD_MS = 3000;

/**
 * Which message a picture belongs to while it is still being read. The clipboard hands its bytes
 * over when the owner has them, so a Send in that gap would go out without the picture and the
 * picture would turn up in the next message. A send therefore waits for the reads under way,
 * bounded by {@link PASTE_HOLD_MS}; a read that ends after its message went, or after the draft
 * was cleared, is dropped. Pure: the surface owns the clock.
 */
export class ReadGate {
  #epoch = 0;
  #reading = 0;
  #waiting: (() => void) | null = null;

  get reading(): boolean {
    return this.#reading > 0;
  }

  get pending(): number {
    return this.#reading;
  }

  /** A read starts. The ticket goes back into {@link ReadGate.end}. */
  begin(): number {
    this.#reading++;
    return this.#epoch;
  }

  /**
   * A read ends. `attach` runs only when its message is still the one being written; a send that
   * waited for the last read runs after it. Returns whether the read was current.
   */
  end(ticket: number, attach: () => void): boolean {
    const current = ticket === this.#epoch;
    if (current) attach();
    this.#reading--;
    if (this.#reading === 0) this.#release();
    return current;
  }

  /** Runs `proceed` now, or when the last read has ended. Returns whether it had to wait. */
  afterReading(proceed: () => void): boolean {
    if (this.#reading === 0) {
      proceed();
      return false;
    }
    this.#waiting = proceed;
    return true;
  }

  /** A send is waiting for a read. */
  get holding(): boolean {
    return this.#waiting !== null;
  }

  /**
   * The wait ran out: the send goes now and the reads still under way no longer belong to it.
   * Returns whether it left a picture behind.
   */
  expire(): boolean {
    const proceed = this.#waiting;
    if (!proceed) return false;
    const left = this.#reading > 0;
    if (left) this.#epoch++;
    this.#waiting = null;
    proceed();
    return left;
  }

  /** The draft is gone: reads under way belong to nothing and a waiting send is dropped. */
  abandon(): void {
    this.#epoch++;
    this.#waiting = null;
  }

  #release(): void {
    const proceed = this.#waiting;
    this.#waiting = null;
    proceed?.();
  }
}
