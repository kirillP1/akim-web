import { describe, expect, it } from 'vitest';
import { signEvent, verifyEvent, type UnsignedEvent } from '../../src/nostr/event';
import { createKeyPair } from '../../src/nostr/keys';
import {
  NONCE_TAG,
  applyMined,
  countLeadingZeroBits,
  estimateAttempts,
  mineSync,
  readNonce,
  verifyWork,
  withNonce,
} from '../../src/nostr/pow';

const pair = createKeyPair();

function baseEvent(): UnsignedEvent {
  return {
    pubkey: pair.publicKey,
    created_at: 1_700_000_000,
    kind: 1111,
    tags: [
      ['I', 'https://example.com/a'],
      ['K', 'web'],
      ['i', 'https://example.com/a'],
      ['k', 'web'],
    ],
    content: 'Комментарий к статье',
  };
}

describe('NIP-13: сложность', () => {
  it('считает нулевые биты как в примере спецификации', () => {
    expect(countLeadingZeroBits('000000000e9d97a1ab09fc381030b346cdd7a142ad57e6df0b46dc9bef6c7e2d')).toBe(36);
  });

  it('считает нулевые биты для id официального примера майнинга', () => {
    expect(countLeadingZeroBits('000006d8c378af1779d2feebc7603a125d99eca0ccf1085959b307f64e5dd358')).toBe(21);
  });

  it('возвращает 0 для id, начинающегося с ненулевого полубайта', () => {
    expect(countLeadingZeroBits('f'.repeat(64))).toBe(0);
    expect(countLeadingZeroBits('8'.padEnd(64, '0'))).toBe(0);
    expect(countLeadingZeroBits('7'.padEnd(64, '0'))).toBe(1);
    expect(countLeadingZeroBits('4'.padEnd(64, '0'))).toBe(1);
    expect(countLeadingZeroBits('2'.padEnd(64, '0'))).toBe(2);
    expect(countLeadingZeroBits('1'.padEnd(64, '0'))).toBe(3);
  });
});

describe('NIP-13: майнинг', () => {
  it('находит nonce с требуемой сложностью и id совпадает с подписанным', () => {
    const mined = mineSync(baseEvent(), { target: 12 });
    expect(mined).not.toBeNull();
    const result = mined as NonNullable<typeof mined>;
    expect(result.difficulty).toBeGreaterThanOrEqual(12);
    expect(countLeadingZeroBits(result.id)).toBe(result.difficulty);

    const withNonceEvent = applyMined(baseEvent(), result);
    const signed = signEvent(withNonceEvent, pair.secretKey);
    expect(signed.id).toBe(result.id);
    expect(verifyEvent(signed)).toBe(true);
    expect(verifyWork(signed, 12)).toBe(result.difficulty);
  });

  it('заявленная сложность записывается в тег и не даёт занизить требование', () => {
    const mined = mineSync(baseEvent(), { target: 10 });
    const result = mined as NonNullable<typeof mined>;
    const event = applyMined(baseEvent(), result);
    const tag = event.tags.find((entry) => entry[0] === NONCE_TAG);
    expect(tag).toEqual([NONCE_TAG, result.nonce, '10']);
  });

  it('отклоняет событие без тега nonce', () => {
    const signed = signEvent(baseEvent(), pair.secretKey);
    expect(verifyWork(signed, 0)).toBeNull();
    expect(readNonce(signed)).toBeNull();
  });

  it('отклоняет событие с заявленной сложностью ниже требуемой', () => {
    const mined = mineSync(baseEvent(), { target: 4 }) as NonNullable<ReturnType<typeof mineSync>>;
    const signed = signEvent(applyMined(baseEvent(), mined), pair.secretKey);
    expect(verifyWork(signed, 4)).toBeGreaterThanOrEqual(4);
    expect(verifyWork(signed, 30)).toBeNull();
  });

  it('не меняет прочие теги и не дублирует nonce', () => {
    const tags = withNonce([['I', 'x'], ['nonce', '1', '2'], ['K', 'web'], ['nonce', '3', '4']], 'abc', 5);
    expect(tags).toEqual([
      ['I', 'x'],
      ['nonce', 'abc', '5'],
      ['K', 'web'],
    ]);
  });

  it('уважает maxAttempts и abort', () => {
    expect(mineSync(baseEvent(), { target: 40, maxAttempts: 50 })).toBeNull();
    const controller = new AbortController();
    controller.abort();
    expect(mineSync(baseEvent(), { target: 8, signal: controller.signal })).toBeNull();
  });

  it('оценивает среднее число попыток как 2^target', () => {
    expect(estimateAttempts(0)).toBe(1);
    expect(estimateAttempts(16)).toBe(65536);
  });

  it('одинаковый вход даёт один и тот же найденный nonce (детерминизм)', () => {
    const first = mineSync(baseEvent(), { target: 8 }) as NonNullable<ReturnType<typeof mineSync>>;
    const second = mineSync(baseEvent(), { target: 8 }) as NonNullable<ReturnType<typeof mineSync>>;
    expect(first.nonce).toBe(second.nonce);
    expect(first.id).toBe(second.id);
  });

  it('не ломается на юникоде и кавычках в content', () => {
    const event = { ...baseEvent(), content: 'Он сказал: "привет"\nи ушёл\\ ' };
    const mined = mineSync(event, { target: 8 }) as NonNullable<ReturnType<typeof mineSync>>;
    const signed = signEvent(applyMined(event, mined), pair.secretKey);
    expect(signed.id).toBe(mined.id);
    expect(verifyEvent(signed)).toBe(true);
  });
});
