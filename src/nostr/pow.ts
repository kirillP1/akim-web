/**
 * NIP-13: доказательство работы для событий.
 *
 * Сложность (difficulty) — число старших нулевых битов в id события.
 * Майнер перебирает значение тега `nonce`, пересчитывая id, пока не наберёт
 * нужное число нулевых битов. Третий элемент тега `nonce` — заявленная сложность:
 * так нельзя «случайно» проскочить на низкой сложности, а затем выдать себя за
 * событие с высокой.
 *
 * Горячий цикл оптимизирован: канонический вид события сериализуется один раз,
 * а цифры nonce записываются в уже готовый UTF-8 буфер по известному смещению.
 */

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '../lib/hex';
import { serialiseForId, type NostrTag, type UnsignedEvent } from './event';

export const NONCE_TAG = 'nonce';
/** Одинаковая сложность для всех авторов. */
export const COMMENT_WORK_BITS = 8;
/** Ширина значения nonce в десятичных цифрах: 16 знаков хватает на 10^16 попыток. */
export const NONCE_WIDTH = 16;

/** Число старших нулевых битов в hex-строке id (NIP-13). */
export function countLeadingZeroBits(hex: string): number {
  let count = 0;
  for (let index = 0; index < hex.length; index += 1) {
    const nibble = Number.parseInt(hex[index] as string, 16);
    if (nibble === 0) {
      count += 4;
      continue;
    }
    count += Math.clz32(nibble) - 28;
    return count;
  }
  return count;
}

export function difficultyOf(id: string): number {
  return countLeadingZeroBits(id);
}

export interface NonceInfo {
  nonce: string;
  /** Заявленная сложность (третий элемент тега). */
  target: number;
  /** Фактическая сложность id. */
  actual: number;
}

export function readNonce(event: { id: string; tags: NostrTag[] }): NonceInfo | null {
  for (const tag of event.tags) {
    if (tag[0] !== NONCE_TAG) continue;
    const value = tag[1];
    if (typeof value !== 'string') return null;
    const target = Number(tag[2]);
    return {
      nonce: value,
      target: Number.isFinite(target) ? target : 0,
      actual: difficultyOf(event.id),
    };
  }
  return null;
}

/**
 * Работа подтверждена, если событие заявило сложность не ниже требуемой
 * и реально её набрало. Возвращает фактическую сложность либо null.
 */
export function verifyWork(event: { id: string; tags: NostrTag[] }, required: number): number | null {
  const info = readNonce(event);
  if (!info) return null;
  if (info.target < required) return null;
  if (info.actual < info.target) return null;
  return info.actual;
}

/** Заменяет (или добавляет) тег nonce, сохраняя порядок остальных тегов. */
export function withNonce(tags: NostrTag[], nonce: string, target: number): NostrTag[] {
  const result: NostrTag[] = [];
  let replaced = false;
  for (const tag of tags) {
    if (tag[0] !== NONCE_TAG) {
      result.push(tag);
      continue;
    }
    if (replaced) continue;
    replaced = true;
    result.push([NONCE_TAG, nonce, String(target)]);
  }
  if (!replaced) result.push([NONCE_TAG, nonce, String(target)]);
  return result;
}

export interface MineOptions {
  target: number;
  maxAttempts?: number;
  onProgress?: (attempts: number, hashesPerSecond: number) => void;
  progressIntervalMs?: number;
  now?: () => number;
  signal?: AbortSignal;
}

export interface MinedResult {
  id: string;
  nonce: string;
  /** Заявленная (и достигнутая) сложность. */
  target: number;
  /** Фактическая сложность id — может быть выше заявленной. */
  difficulty: number;
  attempts: number;
  elapsedMs: number;
}

/** Быстрая проверка старших нулевых битов по байтам хеша, без hex-строки. */
function hasLeadingBits(hash: Uint8Array, target: number): boolean {
  const fullBytes = target >> 3;
  for (let index = 0; index < fullBytes; index += 1) if (hash[index] !== 0) return false;
  const restBits = target & 7;
  if (restBits === 0) return true;
  const byte = hash[fullBytes];
  if (byte === undefined) return true;
  return byte < 1 << (8 - restBits);
}

/** Синхронный майнинг. null — попытки исчерпаны или сработал abort. */
export function mineSync(event: UnsignedEvent, options: MineOptions): MinedResult | null {
  const { target } = options;
  if (!Number.isInteger(target) || target < 0 || target > 256) {
    throw new RangeError(`Некорректная сложность: ${target}`);
  }
  const maxAttempts = options.maxAttempts ?? Number.POSITIVE_INFINITY;
  const progressIntervalMs = options.progressIntervalMs ?? 300;
  const now = options.now ?? (() => performance.now());

  const placeholder = '0'.repeat(NONCE_WIDTH);
  const tagged: UnsignedEvent = { ...event, tags: withNonce(event.tags, placeholder, target) };
  const probe = serialiseForId({ ...tagged, tags: withNonce(tagged.tags, '\u0000', target) });
  const markerIndex = probe.indexOf('\u0000');
  if (markerIndex < 0) throw new Error('Не удалось найти позицию nonce в сериализации');

  const prefix = probe.slice(0, markerIndex);
  const suffix = probe.slice(markerIndex + 1);
  const bytes = utf8ToBytes(prefix + placeholder + suffix);
  const offset = utf8ToBytes(prefix).length;

  const startedAt = now();
  let lastReport = startedAt;
  let attempts = 0;

  for (let counter = 0; counter < maxAttempts; counter += 1) {
    if ((counter & 0x3ff) === 0 && options.signal?.aborted) return null;
    const digits = String(counter);
    if (digits.length > NONCE_WIDTH) return null;
    const pad = NONCE_WIDTH - digits.length;
    for (let index = 0; index < pad; index += 1) bytes[offset + index] = 48;
    for (let index = 0; index < digits.length; index += 1) {
      bytes[offset + pad + index] = digits.charCodeAt(index);
    }
    const hash = sha256(bytes);
    attempts += 1;
    if (hasLeadingBits(hash, target)) {
      const hex = bytesToHex(hash);
      return {
        id: hex,
        nonce: String(counter).padStart(NONCE_WIDTH, '0'),
        target,
        difficulty: countLeadingZeroBits(hex),
        attempts,
        elapsedMs: now() - startedAt,
      };
    }
    if (options.onProgress) {
      const stamp = now();
      if (stamp - lastReport >= progressIntervalMs) {
        const elapsed = (stamp - startedAt) / 1000;
        options.onProgress(attempts, elapsed > 0 ? attempts / elapsed : 0);
        lastReport = stamp;
      }
    }
  }
  return null;
}

/** Собирает теги события с найденным nonce — id должен совпасть с результатом майнинга. */
export function applyMined(event: UnsignedEvent, mined: MinedResult): UnsignedEvent {
  return { ...event, tags: withNonce(event.tags, mined.nonce, mined.target) };
}

/** Среднее число попыток для достижения сложности. */
export function estimateAttempts(target: number): number {
  return 2 ** Math.max(0, target);
}
