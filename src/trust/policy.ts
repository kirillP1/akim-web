/**
 * Политика допуска и ранжирования.
 *
 * Здесь зашита основная идея задания: стоимость публикации зависит от доверия.
 * Свой ключ и люди, на которых вы подписаны лично, публикуют комментарий даром
 * (0 бит работы). Чем дальше автор от вашей сети доверия, тем больше бит он
 * обязан намайнить — то есть тем дороже каждый спам-комментарий. Спамер с
 * тысячей свежих ключей платит полную цену за каждый ключ, а честный участник,
 * известный вашим контактам, не платит почти ничего.
 *
 * Важно: политика применяется и на приёме, и при фильтрации. Событие с
 * недостаточной работой не отбрасывается молча — оно уходит вниз списка и
 * помечается, чтобы разговор не рвался при смене сети доверия: сегодня автор
 * незнаком, завтра вы подписались на его друга.
 */

import type { TrustSnapshot } from '../trust/graph';
import { distanceOf, tierOf, trustOf, type TrustTier } from '../trust/graph';

export interface PostingPolicy {
  /** Минимум бит для своего ключа: минимальная работа, но не ноль. */
  self: number;
  /** Минимум бит для автора, известного лично (расстояние 1). */
  trusted: number;
  /** Минимум для знакомого (расстояние 2). */
  acquaintance: number;
  /** Минимум для дальнего знакомого (расстояние 3). */
  distant: number;
  /** Минимум для всех остальных. */
  stranger: number;
}

/**
 * Уровни подобраны под реальную скорость в браузере (~150 тыс. хешей/с):
 * своему ключу и друзьям — мгновенно, незнакомцу — около семи секунд.
 * Разница в 4000 раз и есть цена спама: тысяча свежих ключей = тысяча таких пауз,
 * а честный участник, знакомый вашим контактам, платит долями секунды.
 *
 * Уровни «свой» и «доверенный» совпадают намеренно: иначе комментарий, написанный
 * в чужой сети (где вы были своим и намайнили минимум), при подписке на вас
 * помечался бы как недостаточно проработанный — доверие и работа противоречили бы
 * друг другу. Минимальный порог — это порог для тех, кому доверяют.
 */
export const DEFAULT_POLICY: PostingPolicy = {
  self: 8,
  trusted: 8,
  acquaintance: 12,
  distant: 16,
  stranger: 20,
};

/**
 * Требуемая сложность для автора в данной сети доверия.
 * Чем выше доверие — тем меньше бит.
 */
export function requiredDifficulty(
  snapshot: TrustSnapshot,
  pubkey: string | null,
  policy: PostingPolicy = DEFAULT_POLICY,
): number {
  if (!pubkey) return policy.stranger;
  if (!snapshot.root) return policy.stranger;
  if (pubkey === snapshot.root) return policy.self;

  const depth = distanceOf(snapshot, pubkey);
  switch (depth) {
    case 1:
      return policy.trusted;
    case 2:
      return policy.acquaintance;
    case 3:
      return policy.distant;
    default:
      return policy.stranger;
  }
}

export interface AuthorStanding {
  pubkey: string;
  trust: number;
  distance: number;
  tier: TrustTier;
  /** Требуемая работа при публикации в этой сети. */
  required: number;
}

export function standingOf(
  snapshot: TrustSnapshot,
  pubkey: string,
  policy: PostingPolicy = DEFAULT_POLICY,
): AuthorStanding {
  const trust = trustOf(snapshot, pubkey);
  const distance = distanceOf(snapshot, pubkey);
  return {
    pubkey,
    trust,
    distance,
    tier: tierOf(trust, distance),
    required: requiredDifficulty(snapshot, pubkey, policy),
  };
}

export interface RankingInput {
  /** Фактическая сложность доказательства работы события. */
  difficulty: number;
  createdAt: number;
  /** Доверие автора в текущей сети. */
  trust: number;
  /** Кратчайшее расстояние по подпискам; -1 — вне сети. */
  distance: number;
  /** id события — стабильный тай-брейк. */
  id: string;
}

/**
 * Оценка комментария для сортировки: доверие является главным фактором,
 * работа — вторым (защита от свежих аккаунтов внутри одного уровня доверия),
 * время — третьим, чтобы новые сообщения не тонули навсегда.
 *
 * Веса подобраны так, чтобы один уровень доверия нельзя было перебить работой:
 * разница между уровнями (1.0) больше суммарного вклада работы (до 0.5).
 */
export function rankingScore(input: RankingInput): number {
  const trustPart = Math.min(1, Math.max(0, input.trust)) * 1.0;
  const workPart = Math.min(1, input.difficulty / 32) * 0.5;
  const freshnessPart = freshness(input.createdAt);
  return trustPart + workPart + freshnessPart;
}

/** Свежесть: 1 для только что написанного, 0 через 14 дней; медленно убывает. */
export function freshness(createdAt: number, now = Date.now()): number {
  const ageDays = Math.max(0, (now - createdAt * 1000) / 86_400_000);
  return 0.25 * Math.exp(-ageDays / 14);
}

/**
 * Сравнение двух сообщений: сначала по оценке, затем по времени (новые выше),
 * затем по id — чтобы порядок был детерминированным на всех клиентах.
 */
export function compareRanked(left: RankingInput, right: RankingInput, now = Date.now()): number {
  const leftScore = rankingScore({ ...left, createdAt: left.createdAt });
  const rightScore = rankingScore({ ...right, createdAt: right.createdAt });
  if (Math.abs(leftScore - rightScore) > 1e-9) return rightScore - leftScore;
  if (left.createdAt !== right.createdAt) return right.createdAt - left.createdAt;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export interface AdmissionResult {
  accepted: boolean;
  /** Фактическая сложность (0, если тега nonce нет). */
  difficulty: number;
  required: number;
  reason: 'ok' | 'insufficient-work' | 'no-work';
}

/**
 * Проверка события на соответствие политике. Само событие при этом уже
 * проверено криптографически — здесь только экономическая часть.
 */
export function checkAdmission(
  snapshot: TrustSnapshot,
  event: { id: string; pubkey: string; tags: string[][] },
  actualDifficulty: number,
  policy: PostingPolicy = DEFAULT_POLICY,
): AdmissionResult {
  const required = requiredDifficulty(snapshot, event.pubkey, policy);
  const hasNonce = event.tags.some((tag) => tag[0] === 'nonce');
  if (!hasNonce && required > 0) {
    return { accepted: false, difficulty: actualDifficulty, required, reason: 'no-work' };
  }
  if (actualDifficulty < required) {
    return {
      accepted: false,
      difficulty: actualDifficulty,
      required,
      reason: 'insufficient-work',
    };
  }
  return { accepted: true, difficulty: actualDifficulty, required, reason: 'ok' };
}
