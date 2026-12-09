import { describe, expect, it } from 'vitest';
import { computeTrust, distanceOf, tierOf, trustOf } from '../../src/trust/graph';
import { DEFAULT_POLICY, requiredDifficulty } from '../../src/trust/policy';
import { createKeyPair } from '../../src/nostr/keys';

/**
 * Сценарий из задания: сеть доверия должна опускать спамеров вниз и упрощать
 * задачу для тех, кому доверяют. Проверяем на конкретном графе, как меняется
 * требуемая работа при подписке.
 */
describe('влияние сети доверия на стоимость публикации', () => {
  const me = createKeyPair().publicKey;
  const friend = createKeyPair().publicKey;
  const friendOfFriend = createKeyPair().publicKey;
  const stranger = createKeyPair().publicKey;
  const spammer = createKeyPair().publicKey;
  const sybils = Array.from({ length: 40 }, () => createKeyPair().publicKey);

  const beforeFollow = computeTrust({ root: me, follows: new Map() });

  const follows = new Map<string, string[]>([
    [me, [friend]],
    [friend, [friendOfFriend]],
    [spammer, sybils],
  ]);
  for (const sybil of sybils) follows.set(sybil, [spammer, ...sybils.filter((other) => other !== sybil)]);
  const afterFollow = computeTrust({ root: me, follows });

  it('до подписки всем нужна максимальная работа', () => {
    for (const key of [friend, friendOfFriend, stranger]) {
      expect(requiredDifficulty(beforeFollow, key)).toBe(DEFAULT_POLICY.stranger);
    }
  });

  it('после подписки другу нужно меньше работы, чем незнакомцу', () => {
    const friendCost = requiredDifficulty(afterFollow, friend);
    const strangerCost = requiredDifficulty(afterFollow, stranger);
    expect(friendCost).toBe(DEFAULT_POLICY.trusted);
    expect(friendCost).toBeLessThan(strangerCost);
    expect(strangerCost).toBe(DEFAULT_POLICY.stranger);
  });

  it('друг друга обходится дешевле незнакомца, но дороже прямого контакта', () => {
    const direct = requiredDifficulty(afterFollow, friend);
    const secondHand = requiredDifficulty(afterFollow, friendOfFriend);
    const unknown = requiredDifficulty(afterFollow, stranger);
    expect(direct).toBeLessThan(secondHand);
    expect(secondHand).toBeLessThan(unknown);
  });

  it('свой ключ и прямой контакт стоят одинаково дёшево — минимальный порог', () => {
    const own = requiredDifficulty(afterFollow, me);
    expect(own).toBe(DEFAULT_POLICY.self);
    expect(own).toBe(requiredDifficulty(afterFollow, friend));
    expect(own).toBeLessThan(requiredDifficulty(afterFollow, friendOfFriend));
  });

  it('сорок сирийских аккаунтов спамера не получают доверия', () => {
    for (const sybil of sybils) {
      expect(trustOf(afterFollow, sybil)).toBe(0);
      expect(distanceOf(afterFollow, sybil)).toBe(-1);
      expect(requiredDifficulty(afterFollow, sybil)).toBe(DEFAULT_POLICY.stranger);
    }
    expect(trustOf(afterFollow, spammer)).toBe(0);
  });

  it('уровни доверия в снимке согласованы с расстоянием', () => {
    expect(tierOf(trustOf(afterFollow, me), distanceOf(afterFollow, me))).toBe('self');
    expect(tierOf(trustOf(afterFollow, friend), distanceOf(afterFollow, friend))).toBe('trusted');
    expect(tierOf(trustOf(afterFollow, stranger), distanceOf(afterFollow, stranger))).toBe('unknown');
  });

  it('отношение стоимостей спама и честного комментария измеряется тысячами', () => {
    // Спамеру нужны 2^20 попыток, другу — 2^10: в 1024 раза дороже за один комментарий.
    const spamCost = 2 ** requiredDifficulty(afterFollow, stranger);
    const friendCost = 2 ** requiredDifficulty(afterFollow, friend);
    expect(spamCost / friendCost).toBeGreaterThanOrEqual(1000);
  });
});
