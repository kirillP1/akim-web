import { describe, expect, it } from 'vitest';
import { computeId, serialiseForId, signEvent, verifyEvent } from '../../src/nostr/event';
import { createKeyPair, parseKeyInput, decodeNpub, encodeNpub, selfTestKey } from '../../src/nostr/keys';

/**
 * Вектор из NIP-13 (раздел «Example mined note»). Если сериализация отличается от
 * спецификации хотя бы одним символом, id не совпадёт.
 */
const NIP13_VECTOR = {
  id: '000006d8c378af1779d2feebc7603a125d99eca0ccf1085959b307f64e5dd358',
  pubkey: 'a48380f4cfcc1ad5378294fcac36439770f9c878dd880ffa94bb74ea54a6f243',
  created_at: 1651794653,
  kind: 1,
  tags: [['nonce', '776797', '20']],
  content: "It's just me mining my own business",
  sig: '284622fc0a3f4f1303455d5175f7ba962a3300d136085b9566801bc2e0699de0c7e31e44c81fb40ad9049173742e904713c3594a1da0fc5d2382a25c11aba977',
};

describe('NIP-01 сериализация и проверка событий', () => {
  it('воспроизводит id официального вектора NIP-13', () => {
    expect(computeId(NIP13_VECTOR)).toBe(NIP13_VECTOR.id);
  });

  it('проверяет подпись официального вектора', () => {
    expect(verifyEvent(NIP13_VECTOR)).toBe(true);
  });

  it('не экранирует не-ASCII и не экранирует U+2028 (в отличие от JSON.stringify)', () => {
    const base = {
      pubkey: 'a'.repeat(64),
      created_at: 1,
      kind: 1,
      tags: [['t', 'привет']],
      content: 'строка\u2028тест',
    };
    expect(serialiseForId(base)).toContain('строка\u2028тест');
    expect(serialiseForId(base)).not.toContain('\\u2028');
  });

  it('экранирует ровно 7 управляющих символов', () => {
    const base = { pubkey: 'a'.repeat(64), created_at: 1, kind: 1, tags: [], content: 'a\nb"c\\d\te\rf\bg\fh' };
    expect(serialiseForId(base)).toContain('"a\\nb\\"c\\\\d\\te\\rf\\bg\\fh"');
  });

  it('отклоняет подделку: изменённый content ломает id', () => {
    expect(verifyEvent({ ...NIP13_VECTOR, content: 'подмена' })).toBe(false);
  });

  it('отклоняет подпись чужим ключом', () => {
    expect(verifyEvent({ ...NIP13_VECTOR, pubkey: 'b'.repeat(64) })).toBe(false);
  });

  it('подписывает и проверяет собственное событие', () => {
    const { secretKey, publicKey } = createKeyPair();
    const event = signEvent(
      { pubkey: publicKey, created_at: 1_700_000_000, kind: 1111, tags: [['I', 'https://example.com/a']], content: 'Привет' },
      secretKey,
    );
    expect(verifyEvent(event)).toBe(true);
    expect(event.id).toHaveLength(64);
    expect(event.sig).toHaveLength(128);
  });

  it('отклоняет одиночный суррогат в content', () => {
    const { secretKey, publicKey } = createKeyPair();
    const event = signEvent(
      { pubkey: publicKey, created_at: 1, kind: 1, tags: [], content: '\uD800' },
      secretKey,
    );
    expect(verifyEvent(event)).toBe(false);
  });
});

describe('NIP-19 ключи', () => {
  it('декодирует npub из примера спецификации', () => {
    expect(decodeNpub('npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6')).toBe(
      '3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d',
    );
  });

  it('кодирует npub в точности как спецификация', () => {
    expect(encodeNpub('3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d')).toBe(
      'npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6',
    );
  });

  it('разбирает nsec из примера спецификации', () => {
    const parsed = parseKeyInput('nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5');
    expect(parsed).toEqual({
      kind: 'secret',
      secretKey: '67dea2ed018072d675f5415ecfaed7d2597555e202d85b3d65ea4e58d2d92ffa',
    });
  });

  it('круговой путь: секрет → nsec → секрет, и самопроверка подписи', () => {
    const pair = createKeyPair();
    const back = parseKeyInput(pair.nsec);
    expect(back).toEqual({ kind: 'secret', secretKey: pair.secretKey });
    expect(selfTestKey(pair.secretKey)).toBe(true);
    expect(parseKeyInput(pair.npub)).toEqual({ kind: 'public', publicKey: pair.publicKey });
  });

  it('отклоняет испорченную контрольную сумму bech32', () => {
    expect(parseKeyInput('nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe6')).toBeNull();
  });
});
