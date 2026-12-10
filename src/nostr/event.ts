/**
 * Событие Nostr (NIP-01): структура, каноническая сериализация, id и подпись.
 *
 * Сериализация в точности по NIP-01: массив [0, pubkey, created_at, kind, tags, content],
 * без пробелов, с экранированием только управляющих символов и кавычек/обратной косой черты.
 * Отличается от JSON.stringify тем, что не экранирует юникод, а также не экранирует
 * 0x7F и U+2028/2029 — ровно как требует спецификация.
 */

import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, isHex32, isHex64, isWellFormedUnicode, utf8ToBytes } from '../lib/hex';

export type NostrTag = string[];

export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: NostrTag[];
  content: string;
  sig: string;
}

export interface UnsignedEvent {
  pubkey: string;
  created_at: number;
  kind: number;
  tags: NostrTag[];
  content: string;
}

export const KIND_PROFILE = 0;
export const KIND_NOTE = 1;
export const KIND_REACTION = 7;
export const KIND_COMMENT = 1111;

/** Общий порядок для заменяемых событий и голоса одного автора. */
export function isNewerEvent(incoming: NostrEvent, previous: NostrEvent | undefined): boolean {
  return !previous || incoming.created_at > previous.created_at
    || (incoming.created_at === previous.created_at && incoming.id < previous.id);
}

const ESCAPES: Record<string, string> = {
  '\n': '\\n',
  '"': '\\"',
  '\\': '\\\\',
  '\r': '\\r',
  '\t': '\\t',
  '\b': '\\b',
  '\f': '\\f',
};

/** Строка в кавычках по правилам NIP-01 (экранируются только 7 управляющих символов). */
export function escapeContent(value: string): string {
  return `"${value.replace(/[\\"\n\r\t\b\f]/g, (char) => ESCAPES[char] as string)}"`;
}

/** Каноническая строка тега: массив строк без пробелов. */
export function serialiseTags(tags: NostrTag[]): string {
  const parts: string[] = [];
  for (const tag of tags) {
    const items: string[] = [];
    for (const item of tag) items.push(escapeContent(item));
    parts.push(`[${items.join(',')}]`);
  }
  return `[${parts.join(',')}]`;
}

/** Строка, хеш которой и есть id события. */
export function serialiseForId(event: UnsignedEvent): string {
  return `[0,${escapeContent(event.pubkey)},${event.created_at},${event.kind},${serialiseTags(
    event.tags,
  )},${escapeContent(event.content)}]`;
}

export function computeId(event: UnsignedEvent): string {
  return bytesToHex(sha256(utf8ToBytes(serialiseForId(event))));
}

/** Подписывает событие закрытым ключом (hex, 32 байта). */
export function signEvent(event: UnsignedEvent, secretKeyHex: string): NostrEvent {
  const id = computeId(event);
  const sig = bytesToHex(schnorr.sign(hexToBytes(id), hexToBytes(secretKeyHex)));
  return { ...event, id, sig };
}

/** Полная проверка события: формат, пересчёт id, подпись по x-only ключу. */
export function verifyEvent(event: unknown): event is NostrEvent {
  if (!event || typeof event !== 'object') return false;
  const candidate = event as Record<string, unknown>;
  const { id, pubkey, created_at: createdAt, kind, tags, content, sig } = candidate;
  if (!isHex32(id) || !isHex32(pubkey) || !isHex64(sig)) return false;
  if (typeof content !== 'string' || typeof kind !== 'number' || typeof createdAt !== 'number') return false;
  if (!Number.isInteger(kind) || kind < 0 || kind > 65535) return false;
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) return false;
  if (!Array.isArray(tags)) return false;
  for (const tag of tags) {
    if (!Array.isArray(tag) || tag.length === 0) return false;
    for (const item of tag) if (typeof item !== 'string') return false;
  }
  if (!isWellFormedUnicode(content)) return false;
  for (const tag of tags) for (const item of tag) if (!isWellFormedUnicode(item)) return false;
  const recomputed = computeId({ pubkey, created_at: createdAt, kind, tags: tags as NostrTag[], content });
  if (recomputed !== id) return false;
  try {
    return schnorr.verify(hexToBytes(sig), hexToBytes(id), hexToBytes(pubkey));
  } catch {
    return false;
  }
}

/** Проверка только формата, без подписи (для уже проверенных событий из кэша). */
export function isWellFormedEvent(event: unknown): event is NostrEvent {
  if (!event || typeof event !== 'object') return false;
  const candidate = event as Record<string, unknown>;
  return (
    isHex32(candidate.id) &&
    isHex32(candidate.pubkey) &&
    isHex64(candidate.sig) &&
    typeof candidate.content === 'string' &&
    typeof candidate.kind === 'number' &&
    typeof candidate.created_at === 'number' &&
    Array.isArray(candidate.tags)
  );
}

export function tagValue(event: NostrEvent, name: string): string | undefined {
  for (const tag of event.tags) if (tag[0] === name) return tag[1];
  return undefined;
}

export function tagValues(event: NostrEvent, name: string): string[] {
  const values: string[] = [];
  for (const tag of event.tags) if (tag[0] === name && typeof tag[1] === 'string') values.push(tag[1]);
  return values;
}

export function tagsNamed(event: NostrEvent, name: string): NostrTag[] {
  return event.tags.filter((tag) => tag[0] === name);
}
