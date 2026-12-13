import { copyFile, mkdtemp, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorker } from "tesseract.js";

type OcrWorker = Pick<Awaited<ReturnType<typeof createWorker>>, "recognize" | "terminate">;
const languages = ["chi_sim", "eng"];

export class ResumeOcr {
  private worker?: OcrWorker;
  private workerPromise?: Promise<OcrWorker>;
  private langPath?: string;
  private langPathPromise?: Promise<string>;
  private idle?: ReturnType<typeof setTimeout>;
  private active?: Promise<unknown>;
  private disposal?: Promise<void>;
  private workerFailure?: (error: Error) => void;
  private closed = false;

  constructor(
    private readonly idleMs = 60_000,
    private readonly startWorker?: (langPath: string) => Promise<OcrWorker>,
    private readonly jobTimeoutMs = 60_000,
  ) {}

  private async languagePath() {
    if (this.langPath) return this.langPath;
    if (this.langPathPromise) return this.langPathPromise;
    let pending: Promise<string> | undefined;
    pending = (async () => {
      const dir = await mkdtemp(join(tmpdir(), "personal-dot-ocr-"));
      try {
        for (const language of languages) {
          const file = language + ".traineddata.gz";
          await copyFile(new URL("./4.0.0_best_int/" + file, import.meta.resolve("@tesseract.js-data/" + language)),
            join(dir, file));
        }
        this.langPath = dir;
        return dir;
      } catch (error) {
        await this.removeLanguages(dir);
        throw error;
      } finally {
        if (this.langPathPromise === pending) this.langPathPromise = undefined;
      }
    })();
    this.langPathPromise = pending;
    return pending;
  }

  private async removeLanguages(dir: string) {
    await Promise.allSettled(languages.map((language) => unlink(join(dir, language + ".traineddata.gz"))));
    await rmdir(dir).catch(() => {});
  }

  private releaseWorker() {
    const worker = this.worker;
    this.worker = undefined;
    this.workerPromise = undefined;
    if (worker) {
      const terminated = worker.terminate().then(() => {}, () => {});
      this.disposal = Promise.race([
        terminated,
        new Promise<void>((resolve) => setTimeout(resolve, 5_000).unref()),
      ]);
    }
    return this.disposal;
  }

  private async ensureWorker() {
    if (this.worker) return this.worker;
    if (this.workerPromise) return this.workerPromise;
    let pending: Promise<OcrWorker> | undefined;
    pending = (async () => {
      const path = await this.languagePath();
      const created = this.startWorker
        ? await this.startWorker(path)
        : await createWorker(languages, undefined, {
          langPath: path,
          cacheMethod: "none",
          errorHandler: (error) => {
            const err = error instanceof Error ? error : new Error(String(error ?? "OCR_FAILED"));
            this.workerFailure?.(err);
          },
        });
      this.worker = created;
      return created;
    })().finally(() => {
      if (this.workerPromise === pending) this.workerPromise = undefined;
    });
    this.workerPromise = pending;
    return pending;
  }

  async run<T>(work: (recognize: (image: Buffer) => Promise<string>) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.closed || this.active) throw new Error("OCR_BUSY");
    signal?.throwIfAborted();
    clearTimeout(this.idle);
    let queue: Promise<unknown> = Promise.resolve();
    const job = Promise.resolve().then(async () => {
      await this.disposal;
      signal?.throwIfAborted();
      return work((image) => {
        const next = queue.then(async () => {
          signal?.throwIfAborted();
          const worker = await this.ensureWorker();
          signal?.throwIfAborted();
          let timer: ReturnType<typeof setTimeout> | undefined;
          let onAbort: (() => void) | undefined;
          const failure = new Promise<never>((_resolve, reject) => {
            this.workerFailure = reject;
            timer = setTimeout(() => reject(new Error("OCR_TIMEOUT")), this.jobTimeoutMs).unref();
            if (signal) {
              onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("CLIENT_CLOSED"));
              if (signal.aborted) onAbort();
              else signal.addEventListener("abort", onAbort, { once: true });
            }
          });
          try {
            const recognized = await Promise.race([worker.recognize(image), failure]);
            signal?.throwIfAborted();
            return recognized.data.text;
          } finally {
            clearTimeout(timer);
            if (onAbort) signal?.removeEventListener("abort", onAbort);
            this.workerFailure = undefined;
          }
        });
        queue = next.catch(() => {});
        return next;
      });
    });
    this.active = job;
    try {
      return await job;
    } catch (error) {
      await this.releaseWorker();
      throw error;
    } finally {
      this.active = undefined;
      if (this.worker && !this.closed) {
        this.idle = setTimeout(() => { void this.releaseWorker(); }, this.idleMs).unref();
      }
    }
  }

  async close() {
    this.closed = true;
    clearTimeout(this.idle);
    await this.active?.catch(() => {});
    await this.releaseWorker();
    if (this.langPath) {
      const dir = this.langPath;
      this.langPath = undefined;
      await this.removeLanguages(dir);
    }
  }
}
