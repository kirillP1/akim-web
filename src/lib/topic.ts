/**
 * Идентификатор темы — это ссылка на обсуждаемый объект (статья, видео, пост).
 *
 * Одна и та же страница должна давать одну и ту же тему, поэтому ссылка
 * нормализуется: протокол и хост в нижнем регистре, отбрасывается фрагмент,
 * сортируются параметры, убирается завершающая косая черта. Это важно для
 * децентрализованной системы: разные клиенты должны сходиться на одном id темы,
 * иначе обсуждение распадётся на несколько несвязанных веток.
 */

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from './hex';

/** Схема, для которой ссылка считается веб-объектом (NIP-73: k="web"). */
export const TOPIC_KIND_WEB = 'web';

export interface Topic {
  /** Нормализованный URL — он же значение тегов I/i и ключ темы. */
  id: string;
  /** Значение тега K/k: "web" для веб-страниц. */
  kind: string;
  /** Хост — для группировки в списке обсуждений. */
  host: string;
}

const TRACKING_PARAMS = [
  /^utm_/,
  /^fbclid$/,
  /^gclid$/,
  /^yclid$/,
  /^mc_cid$/,
  /^mc_eid$/,
  /^igshid$/,
  /^ref$/,
  /^ref_src$/,
];

function isTrackingParam(name: string): boolean {
  const lower = name.toLowerCase();
  return TRACKING_PARAMS.some((pattern) => pattern.test(lower));
}

/**
 * Нормализует ссылку. null — если это не http(s) со корректным хостом.
 */
export function normaliseTopicUrl(raw: string): Topic | null {
  const text = raw.trim();
  if (!text || text.length > 2048) return null;
  if (!/^https?:\/\//i.test(text)) return null;
  if (/\s/.test(text) || /\\/.test(text)) return null;

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!url.hostname || !url.hostname.includes('.')) return null;
  if (!url.hostname.split('.').every((label) => /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/i.test(label))) return null;

  url.hash = '';
  // Параметры сортируются, чтобы порядок в исходной ссылке не создавал новую тему.
  const kept: Array<[string, string]> = [];
  for (const [name, value] of url.searchParams) {
    if (!isTrackingParam(name)) kept.push([name, value]);
  }
  kept.sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : av > bv ? 1 : 0) : a < b ? -1 : 1));

  const params = new URLSearchParams();
  for (const [name, value] of kept) params.append(name, value);
  const search = params.toString();
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const normalised = `${url.protocol}//${url.host}${path}${search ? `?${search}` : ''}`;

  return { id: normalised, kind: TOPIC_KIND_WEB, host: url.host };
}

/** Стабильный ключ темы для локальных индексов (id события — не наш случай). */
export function topicKey(topic: Topic): string {
  return bytesToHex(sha256(utf8ToBytes(`${topic.kind}:${topic.id}`)));
}

/** Домен без www — для человекочитаемого имени темы. */
export function topicDisplayHost(topic: Topic): string {
  return topic.host.replace(/^www\./i, '');
}

/** Человекочитаемый ярлык темы, если у неё ещё нет заголовка. */
export function topicFallbackLabel(topic: Topic): string {
  try {
    const url = new URL(topic.id);
    const path = decodeURIComponent(url.pathname).replace(/\/+$/, '');
    const last = path.split('/').filter(Boolean).pop();
    const host = topicDisplayHost(topic);
    if (!last) return host;
    const cleaned = last.replace(/[-_]+/g, ' ').replace(/\.(html?|php|aspx?)$/i, '');
    return cleaned.length > 2 ? `${host} — ${cleaned}` : host;
  } catch {
    return topic.id;
  }
}

/** Хост из ссылки без нормализации — для подсказок в интерфейсе. */
export function safeHostOf(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    return url.host || null;
  } catch {
    return null;
  }
}
