/**
 * Воркер майнинга. Держит основной поток свободным: SHA-256 в цикле на 20 битах —
 * это десятки миллионов хешей, и в UI-потоке это превратилось бы в зависание.
 */

import { mineSync } from '../nostr/pow';
import type { UnsignedEvent } from '../nostr/event';

export interface MineRequest {
  type: 'mine';
  requestId: string;
  event: UnsignedEvent;
  target: number;
}

export interface CancelRequest {
  type: 'cancel';
  requestId: string;
}

export type WorkerRequest = MineRequest | CancelRequest;

export type WorkerResponse =
  | { type: 'progress'; requestId: string; attempts: number; hashesPerSecond: number }
  | {
      type: 'done';
      requestId: string;
      nonce: string;
      id: string;
      target: number;
      difficulty: number;
      attempts: number;
      elapsedMs: number;
    }
  | { type: 'cancelled'; requestId: string }
  | { type: 'error'; requestId: string; message: string };

const cancelled = new Set<string>();

self.addEventListener('message', (message: MessageEvent<WorkerRequest>) => {
  const request = message.data;
  if (!request || typeof request !== 'object') return;

  if (request.type === 'cancel') {
    cancelled.add(request.requestId);
    return;
  }
  if (request.type !== 'mine') return;

  const { requestId } = request;
  cancelled.delete(requestId);
  const controller = new AbortController();
  const abortPoll = setInterval(() => {
    if (cancelled.has(requestId)) controller.abort();
  }, 120);

  try {
    const result = mineSync(request.event, {
      target: request.target,
      signal: controller.signal,
      progressIntervalMs: 200,
      onProgress: (attempts, hashesPerSecond) => {
        post({ type: 'progress', requestId, attempts, hashesPerSecond });
      },
    });

    if (!result) {
      post(cancelled.has(requestId) ? { type: 'cancelled', requestId } : { type: 'error', requestId, message: 'Не удалось найти nonce' });
      return;
    }
    post({
      type: 'done',
      requestId,
      nonce: result.nonce,
      id: result.id,
      target: result.target,
      difficulty: result.difficulty,
      attempts: result.attempts,
      elapsedMs: result.elapsedMs,
    });
  } catch (error) {
    post({ type: 'error', requestId, message: error instanceof Error ? error.message : String(error) });
  } finally {
    clearInterval(abortPoll);
    cancelled.delete(requestId);
  }
});

function post(response: WorkerResponse): void {
  (self as unknown as Worker).postMessage(response);
}
