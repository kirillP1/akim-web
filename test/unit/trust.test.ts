import { describe, expect, it } from 'vitest';
import { computeTrust, distanceOf, tierOf, trustOf, type TrustGraphInput } from '../../src/trust/graph';

function graph(entries: Record<string, string[]>, root: string | null): TrustGraphInput {
  return { follows: new Map(Object.entries(entries).map(([key, list]) => [key, list])), root };
}

const ME = 'me'.padEnd(64, 'e');
const ALICE = 'alice'.padEnd(64, 'a').slice(0, 64);
const BOB = 'bob'.padEnd(64, 'b');
const CAROL = 'carol'.padEnd(64, 'c');
const MALLORY = 'mallory'.padEnd(64, 'm');
const SYBIL = Array.from({ length: 20 }, (_, index) => `sybil${index}`.padEnd(64, 's').slice(0, 64));

describe('сеть доверия: персонализированный PageRank', () => {
  it('доверяет себе максимально, прямым контактам — высоко', () => {
    const snapshot = computeTrust(
      graph(
        {
          [ME]: [ALICE, BOB],
          [ALICE]: [CAROL],
        },
        ME,
      ),
    );
    expect(trustOf(snapshot, ME)).toBe(1);
    expect(trustOf(snapshot, ALICE)).toBeCloseTo(0.85, 5);
    expect(distanceOf(snapshot, ME)).toBe(0);
    expect(distanceOf(snapshot, ALICE)).toBe(1);
    expect(distanceOf(snapshot, CAROL)).toBe(2);
  });

  it('отдаёт другу друга больше доверия, чем постороннему', () => {
    const snapshot = computeTrust(
      graph(
        {
          [ME]: [ALICE, BOB],
          [ALICE]: [CAROL, MALLORY],
          [BOB]: [CAROL],
        },
        ME,
      ),
    );
    expect(trustOf(snapshot, CAROL)).toBeGreaterThan(trustOf(snapshot, MALLORY));
  });

  it('не даёт доверия кольцу сирийских аккаунтов', () => {
    const ring: Record<string, string[]> = {};
    for (const key of SYBIL) ring[key] = SYBIL.filter((other) => other !== key);
    ring[ME] = [ALICE];
    ring[ALICE] = [CAROL];
    const snapshot = computeTrust(graph(ring, ME));
    const ringTrust = SYBIL.map((key) => trustOf(snapshot, key));
    const maxRing = Math.max(...ringTrust);
    expect(maxRing).toBeLessThan(0.05);
    expect(trustOf(snapshot, ALICE)).toBeGreaterThan(maxRing);
    expect(trustOf(snapshot, CAROL)).toBeGreaterThan(maxRing);
  });

  it('не раздувает доверие массовой подпиской спамера на всех', () => {
    const snapshot = computeTrust(
      graph(
        {
          [ME]: [ALICE, BOB, CAROL],
          [MALLORY]: [ALICE, BOB, CAROL, ME],
        },
        ME,
      ),
    );
    // Спамер подписан на нас, но это не придаёт ему доверия: рёбра направленные.
    expect(distanceOf(snapshot, MALLORY)).toBe(-1);
    expect(trustOf(snapshot, MALLORY)).toBe(0);
    expect(snapshot.byKey.get(MALLORY)?.followsYou).toBe(true);
    expect(snapshot.byKey.get(MALLORY)?.follows).toBe(false);
  });

  it('подписка на вас не даёт доверия, но видна в профиле', () => {
    const snapshot = computeTrust(
      graph(
        {
          [ALICE]: [ME],
        },
        ME,
      ),
    );
    expect(distanceOf(snapshot, ALICE)).toBe(-1);
    expect(trustOf(snapshot, ALICE)).toBe(0);
    expect(snapshot.byKey.get(ALICE)?.followsYou).toBe(true);
  });

  it('возвращает пустой снимок без корня', () => {
    const snapshot = computeTrust(graph({ [ME]: [ALICE] }, null));
    expect(snapshot.size).toBe(0);
    expect(trustOf(snapshot, ALICE)).toBe(0);
    expect(distanceOf(snapshot, ALICE)).toBe(-1);
  });

  it('устойчив к циклам и самоподпискам', () => {
    const snapshot = computeTrust(
      graph(
        {
          [ME]: [ALICE, ME],
          [ALICE]: [BOB, ME],
          [BOB]: [ALICE, BOB],
        },
        ME,
      ),
    );
    expect(Number.isFinite(trustOf(snapshot, BOB))).toBe(true);
    expect(trustOf(snapshot, BOB)).toBeGreaterThan(0);
  });

  it('сходится за разумное число итераций на графе в 5000 узлов', () => {
    const follows: Record<string, string[]> = {};
    const keys = Array.from({ length: 5000 }, (_, index) => `user${index}`.padEnd(64, 'x').slice(0, 64));
    keys.forEach((key, index) => {
      follows[key] = [keys[(index + 1) % keys.length] as string, keys[(index * 7 + 3) % keys.length] as string];
    });
    follows[ME] = [keys[0] as string, keys[1] as string];
    const started = performance.now();
    const snapshot = computeTrust(graph(follows, ME));
    const elapsed = performance.now() - started;
    expect(snapshot.size).toBeGreaterThan(4000);
    expect(snapshot.iterations).toBeLessThanOrEqual(60);
    expect(elapsed).toBeLessThan(3000);
  });

  it('разделяет уровни доверия', () => {
    expect(tierOf(1, 0)).toBe('self');
    expect(tierOf(0.85, 1)).toBe('trusted');
    expect(tierOf(0.3, 2)).toBe('known');
    expect(tierOf(0.01, 5)).toBe('weak');
    expect(tierOf(0, -1)).toBe('unknown');
  });
});
