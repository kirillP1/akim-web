/**
 * Клиент майнера: запускает воркер, показывает прогресс, умеет отменять.
 * В окружении без Worker (тесты, старые браузеры) считает в основном потоке.
 */

import type { UnsignedEvent } from '../nostr/event';
import { mineSync } from '../nostr/pow';

export interface MineProgress {
  attempts: number;
  hashesPerSecond: number;
}

export interface MineOutcome {
  nonce: string;
  id: string;
  target: number;
  difficulty: number;
  attempts: number;
  elapsedMs: number;
}

export interface MineHandle {
  promise: Promise<MineOutcome | null>;
  cancel: () => void;
}

interface PendingJob {
  requestId: string;
  resolve: (outcome: MineOutcome | null) => void;
  reject: (error: Error) => void;
  onProgress?: (progress: MineProgress) => void;
  worker: Worker | null;
  cancelled: boolean;
}

export class Miner {
  private worker: Worker | null = null;
  private workerBroken = false;
  private readonly jobs = new Map<string, PendingJob>();
  private counter = 0;

  private ensureWorker(): Worker | null {
    if (this.workerBroken) return null;
    if (this.worker) return this.worker;
    if (typeof Worker === 'undefined') {
      this.workerBroken = true;
      return null;
    }
    try {
      this.worker = new Worker(new URL('../workers/miner.worker.ts', import.meta.url), { type: 'module' });
    } catch {
      this.workerBroken = true;
      return null;
    }
    this.worker.addEventListener('message', (event: MessageEvent) => this.handleMessage(event.data));
    this.worker.addEventListener('error', () => {
      this.workerBroken = true;
      const broken = this.worker;
      this.worker = null;
      try {
        broken?.terminate();
      } catch {
        /* уже мёртв */
      }
      for (const job of this.jobs.values()) {
        if (!job.worker) continue;
        job.worker = null;
        this.runInline(job);
      }
    });
    return this.worker;
  }

  mine(event: UnsignedEvent, target: number, onProgress?: (progress: MineProgress) => void): MineHandle {
    this.counter += 1;
    const requestId = `mine-${this.counter}`;
    let resolveJob: (outcome: MineOutcome | null) => void = () => undefined;
    let rejectJob: (error: Error) => void = () => undefined;
    const promise = new Promise<MineOutcome | null>((resolve, reject) => {
      resolveJob = resolve;
      rejectJob = reject;
    });

    const job: PendingJob = {
      requestId,
      resolve: resolveJob,
      reject: rejectJob,
      worker: null,
      cancelled: false,
      ...(onProgress ? { onProgress } : {}),
    };
    this.jobs.set(requestId, job);

    const worker = this.ensureWorker();
    if (worker) {
      job.worker = worker;
      worker.postMessage({ type: 'mine', requestId, event, target });
    } else {
      this.runInline(job, event, target);
    }

    return {
      promise,
      cancel: () => {
        job.cancelled = true;
        if (job.worker) job.worker.postMessage({ type: 'cancel', requestId });
        this.jobs.delete(requestId);
        job.resolve(null);
      },
    };
  }

  /** Синхронный расчёт в основном потоке — резервный путь. */
  private runInline(job: PendingJob, event?: UnsignedEvent, target?: number): void {
    queueMicrotask(() => {
      if (job.cancelled) return;
      if (!event || target === undefined) {
        job.reject(new Error('Майнер недоступен'));
        this.jobs.delete(job.requestId);
        return;
      }
      try {
        const result = mineSync(event, {
          target,
          onProgress: (attempts, hashesPerSecond) => job.onProgress?.({ attempts, hashesPerSecond }),
        });
        job.resolve(
          result
            ? {
                nonce: result.nonce,
                id: result.id,
                target: result.target,
                difficulty: result.difficulty,
                attempts: result.attempts,
                elapsedMs: result.elapsedMs,
              }
            : null,
        );
      } catch (error) {
        job.reject(error instanceof Error ? error : new Error(String(error)));
      } finally {
        this.jobs.delete(job.requestId);
      }
    });
  }

  private handleMessage(data: unknown): void {
    if (!data || typeof data !== 'object') return;
    const message = data as { type?: string; requestId?: string };
    if (typeof message.requestId !== 'string') return;
    const job = this.jobs.get(message.requestId);
    if (!job) return;

    if (message.type === 'progress') {
      const progress = message as unknown as MineProgress & { type: string };
      job.onProgress?.({ attempts: progress.attempts, hashesPerSecond: progress.hashesPerSecond });
      return;
    }
    if (message.type === 'done') {
      const done = message as unknown as MineOutcome & { type: string };
      this.jobs.delete(message.requestId);
      job.resolve({
        nonce: done.nonce,
        id: done.id,
        target: done.target,
        difficulty: done.difficulty,
        attempts: done.attempts,
        elapsedMs: done.elapsedMs,
      });
      return;
    }
    if (message.type === 'cancelled') {
      this.jobs.delete(message.requestId);
      job.resolve(null);
      return;
    }
    if (message.type === 'error') {
      const failed = message as unknown as { message: string };
      this.jobs.delete(message.requestId);
      job.reject(new Error(failed.message));
    }
  }

  terminate(): void {
    for (const job of this.jobs.values()) job.resolve(null);
    this.jobs.clear();
    try {
      this.worker?.terminate();
    } catch {
      /* уже остановлен */
    }
    this.worker = null;
  }
}
