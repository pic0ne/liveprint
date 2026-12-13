import { isEdited } from './doc';
import type { ImagePath } from './images';
import { checkpoint, clearCheckpoint, type DocId, type Draft, keepAll, keepDoc, keepImages } from './restore';

/** One writer per store. Typing coalesces while a write is in flight and never waits on image bytes. */
export class Drafts {
  readonly #pending = new Map<DocId, Draft>();
  readonly #errors = new Map<string, string>();
  readonly #notify: () => void;
  #writing: Promise<void> | null = null;
  #latest?: { id: DocId; draft: Draft };
  #replacement?: { id: DocId; draft: Draft; images: ReadonlyMap<ImagePath, Blob>; token: string };
  #checkpoint?: Draft;
  #images = Promise.resolve();

  constructor(notify: () => void) { this.#notify = notify; }

  get warnings(): Iterable<string> { return this.#errors.values(); }

  #report(key: string, warning?: string): void {
    if (warning) this.#errors.set(key, warning);
    else if (!this.#errors.delete(key)) return;
    this.#notify();
  }

  keep(id: DocId, draft: Draft): void {
    if (this.#replacement?.id === id) this.#replacement.draft = draft;
    this.#latest = { id, draft };
    this.#pending.set(id, draft);
    this.#writing ??= this.#write();
  }

  /** Opening Markdown can replace the record in this tab. Until the replacement
   * succeeds, every retry needs its images, including a retry caused by typing. */
  replace(id: DocId, draft: Draft, images: ReadonlyMap<ImagePath, Blob>): Promise<void> {
    this.#replacement = { id, draft, images, token: crypto.randomUUID() };
    this.#clearCheckpoint();
    this.keep(id, draft);
    return this.#writing!;
  }

  #clearCheckpoint(): void {
    if (this.#checkpoint) {
      clearCheckpoint();
      this.#checkpoint = undefined;
    }
  }

  /** Preserve the latest edit even if the browser aborts transactions on unload. */
  checkpoint(): void {
    const latest = this.#latest;
    if (latest && this.#checkpoint !== latest.draft) {
      if (this.#replacement && !isEdited(latest.draft.text, latest.draft.file)) return this.#clearCheckpoint();
      checkpoint(latest.id, latest.draft, this.#replacement?.token);
      this.#checkpoint = latest.draft;
    }
  }

  resumed(id: DocId, draft: Draft): void {
    this.#checkpoint = draft;
    this.keep(id, draft);
  }

  async #write(): Promise<void> {
    while (this.#pending.size > 0) {
      const [id, draft] = this.#pending.entries().next().value!;
      this.#pending.delete(id);
      try {
        const replacement = this.#replacement;
        if (replacement?.id === id) {
          await this.#images;
          await keepAll(id, { ...draft, images: replacement.images }, replacement.token);
          if (this.#replacement === replacement) this.#replacement = undefined;
          this.#report(id + '-images');
        } else await keepDoc(id, draft);
        this.#report(id);
      } catch (error) {
        this.#report(id, `Could not keep a copy of ${draft.file.name} in this browser. ${storageMessage(error)}`);
      }
    }
    // A rejected transaction has not saved this edit. Keep the text available
    // for the session fallback until a successful retry or explicit discard.
    if (this.#latest && !this.#errors.has(this.#latest.id)) {
      this.#latest = undefined;
      this.#clearCheckpoint();
    }
    this.#writing = null;
  }

  images(id: DocId, name: string, images: ReadonlyMap<ImagePath, Blob>, before?: ReadonlyMap<ImagePath, Blob>): Promise<void> {
    if (this.#replacement?.id === id) return this.replace(id, this.#replacement.draft, images);
    const key = id + '-images';
    this.#images = this.#images.then(async () => {
      try {
        await keepImages(id, images, this.#errors.has(key) ? undefined : before);
        this.#report(key);
      } catch (error) {
        this.#report(key, `Could not keep the images of ${name} in this browser. ${storageMessage(error)}`);
      }
    });
    return this.#images;
  }

  /** A document stays locked until the last write made while it was open has landed. */
  async flush(images = true): Promise<void> {
    await Promise.all([this.#writing, images && this.#images]);
  }

  failed(id: DocId): boolean {
    return this.#errors.has(id) || this.#errors.has(id + '-images');
  }

  clear(id: DocId): void {
    if (this.#replacement?.id === id) this.#replacement = undefined;
    if (this.#latest?.id === id) {
      this.#latest = undefined;
      this.#clearCheckpoint();
    }
    this.#report(id);
    this.#report(id + '-images');
  }
}

export function storageMessage(error: unknown): string {
  return error instanceof DOMException && error.name === 'QuotaExceededError'
    ? 'Local storage is full. Save a copy to disk or free space in Recent → Manage local copies.'
    : error instanceof Error ? error.message : String(error);
}
