import { describe, expect, it } from 'vitest';
import { computeTrust } from '../../src/trust/graph';
import {
  DEFAULT_POLICY,
  checkAdmission,
  compareRanked,
  freshness,
  rankingScore,
  requiredDifficulty,
  standingOf,
} from '../../src/trust/policy';

const ME = 'me'.padEnd(64, 'e');
const FRIEND = 'friend'.padEnd(64, 'f');
const FRIEND_FRIEND = 'ff'.padEnd(64, 'a');
const STRANGER = 'stranger'.padEnd(64, 'z');

const snapshot = computeTrust({
  root: ME,
  follows: new Map([
    [ME, [FRIEND]],
    [FRIEND, [FRIEND_FRIEND]],
  ]),
});

describe('политика: сложность растёт с удалением от сети доверия', () => {
  it('свой ключ не майнит', () => {
    expect(requiredDifficulty(snapshot, ME)).toBe(DEFAULT_POLICY.self);
  });

  it('друг майнит меньше, чем незнакомец', () => {
    const friend = requiredDifficulty(snapshot, FRIEND);
    const stranger = requiredDifficulty(snapshot, STRANGER);
    expect(friend).toBeLessThan(stranger);
    expect(friend).toBe(DEFAULT_POLICY.trusted);
    expect(stranger).toBe(DEFAULT_POLICY.stranger);
  });

  it('сложность монотонно не убывает с расстоянием', () => {
    const friend = requiredDifficulty(snapshot, FRIEND);
    const friendFriend = requiredDifficulty(snapshot, FRIEND_FRIEND);
    const stranger = requiredDifficulty(snapshot, STRANGER);
    expect(friend <= friendFriend).toBe(true);
    expect(friendFriend <= stranger).toBe(true);
  });

  it('без входа в систему все считаются незнакомцами', () => {
    const anonymous = computeTrust({ root: null, follows: new Map() });
    expect(requiredDifficulty(anonymous, FRIEND)).toBe(DEFAULT_POLICY.stranger);
  });

  it('выдаёт звание автора с требуемой работой', () => {
    expect(standingOf(snapshot, ME).tier).toBe('self');
    expect(standingOf(snapshot, FRIEND).tier).toBe('trusted');
    expect(standingOf(snapshot, STRANGER).tier).toBe('unknown');
    expect(standingOf(snapshot, STRANGER).required).toBe(DEFAULT_POLICY.stranger);
  });
});

describe('политика: допуск события', () => {
  const tags = (difficulty: number): string[][] => [['I', 'https://example.com'], ['nonce', '0'.repeat(16), String(difficulty)]];

  it('принимает работу не ниже требуемой', () => {
    const result = checkAdmission(snapshot, { id: 'x', pubkey: STRANGER, tags: tags(22) }, 22);
    expect(result.accepted).toBe(true);
    expect(result.reason).toBe('ok');
  });

  it('отклоняет недостаточную работу', () => {
    const result = checkAdmission(snapshot, { id: 'x', pubkey: STRANGER, tags: tags(4) }, 4);
    expect(result.accepted).toBe(false);
    expect(result.reason).toBe('insufficient-work');
    expect(result.required).toBe(DEFAULT_POLICY.stranger);
  });

  it('отклоняет событие без тега nonce для незнакомца', () => {
    const result = checkAdmission(snapshot, { id: 'x', pubkey: STRANGER, tags: [['I', 'u']] }, 0);
    expect(result.accepted).toBe(false);
    expect(result.reason).toBe('no-work');
  });

  it('свой ключ публикует с минимальной работой, но не без неё', () => {
    const withoutWork = checkAdmission(snapshot, { id: 'x', pubkey: ME, tags: [['I', 'u']] }, 0);
    expect(withoutWork.accepted).toBe(false);
    expect(withoutWork.reason).toBe('no-work');

    const minimal = checkAdmission(snapshot, { id: 'x', pubkey: ME, tags: tags(8) }, 8);
    expect(minimal.accepted).toBe(true);
    expect(minimal.required).toBe(DEFAULT_POLICY.self);
  });
});

describe('политика: ранжирование', () => {
  const now = 1_700_000_000;

  it('доверенный автор выше незнакомца при равной работе', () => {
    const trusted = rankingScore({ difficulty: 10, createdAt: now, trust: 0.85, distance: 1, id: 'a' });
    const stranger = rankingScore({ difficulty: 10, createdAt: now, trust: 0, distance: -1, id: 'b' });
    expect(trusted).toBeGreaterThan(stranger);
  });

  it('один уровень доверия нельзя перебить работой', () => {
    const trustedNoWork = rankingScore({ difficulty: 0, createdAt: now, trust: 0.85, distance: 1, id: 'a' });
    const strangerMaxWork = rankingScore({ difficulty: 256, createdAt: now, trust: 0.1, distance: 3, id: 'b' });
    expect(trustedNoWork).toBeGreaterThan(strangerMaxWork);
  });

  it('внутри одного уровня доверия больше работы — выше', () => {
    const more = rankingScore({ difficulty: 24, createdAt: now, trust: 0, distance: -1, id: 'a' });
    const less = rankingScore({ difficulty: 8, createdAt: now, trust: 0, distance: -1, id: 'b' });
    expect(more).toBeGreaterThan(less);
  });

  it('свежесть убывает со временем', () => {
    expect(freshness(now)).toBeGreaterThan(freshness(now - 86_400 * 3));
    expect(freshness(now - 86_400 * 30)).toBeLessThan(0.05);
  });

  it('порядок детерминирован при полном равенстве', () => {
    const left = { difficulty: 10, createdAt: now, trust: 0.5, distance: 2, id: 'aaa' };
    const right = { difficulty: 10, createdAt: now, trust: 0.5, distance: 2, id: 'bbb' };
    expect(compareRanked(left, right)).toBe(-1);
    expect(compareRanked(right, left)).toBe(1);
    expect(compareRanked(left, left)).toBe(0);
  });

  it('новое сообщение при равных прочих условиях выше старого', () => {
    const older = { difficulty: 10, createdAt: now - 60, trust: 0.5, distance: 2, id: 'a' };
    const newer = { difficulty: 10, createdAt: now, trust: 0.5, distance: 2, id: 'b' };
    expect(compareRanked(older, newer)).toBeGreaterThan(0);
  });
});
