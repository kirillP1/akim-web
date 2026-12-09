/**
 * Сборка и разбор комментариев (kind 1111, NIP-22) для темы-ссылки.
 *
 * Схема тегов:
 *  - I/i — нормализованный URL темы, K/k = "web" (NIP-73);
 *  - верхний уровень: I и i совпадают, p/P отсутствуют (автора объекта нет);
 *  - ответ: в e — id родительского комментария, p — его автор, а I остаётся темой.
 *
 * Такой формат понимают другие NIP-22-клиенты, а мы дополнительно опираемся на I
 * как на единственный идентификатор темы.
 */

import { KIND_COMMENT, type NostrEvent, type NostrTag, type UnsignedEvent } from './event';
import { TOPIC_KIND_WEB, type Topic } from '../lib/topic';

export interface CommentDraft {
  topic: Topic;
  content: string;
  parent?: { id: string; pubkey: string } | null;
  createdAt?: number;
  /** Тег nonce добавляется майнером, здесь его нет. */
}

/** Полное имя темы в интерфейсе: заголовок из первого комментария или ярлык. */
export const TOPIC_TITLE_TAG = 'title';

export function buildCommentTags(draft: CommentDraft, topicTitle?: string): NostrTag[] {
  const { topic, parent } = draft;
  const tags: NostrTag[] = [
    ['I', topic.id],
    ['K', topic.kind],
    ['i', topic.id],
    ['k', topic.kind],
  ];
  if (topicTitle) tags.push([TOPIC_TITLE_TAG, topicTitle]);
  if (parent) {
    tags.push(['e', parent.id, '', parent.pubkey]);
    tags.push(['p', parent.pubkey]);
    tags.push(['k', String(KIND_COMMENT)]);
  }
  return tags;
}

export function buildCommentEvent(
  draft: CommentDraft,
  pubkey: string,
  createdAt = draft.createdAt ?? Math.floor(Date.now() / 1000),
): UnsignedEvent {
  return {
    pubkey,
    created_at: createdAt,
    kind: KIND_COMMENT,
    tags: buildCommentTags(draft),
    content: draft.content,
  };
}

/** Прочитанная структура комментария. */
export interface ParsedComment {
  id: string;
  pubkey: string;
  createdAt: number;
  content: string;
  parentId: string | null;
  parentPubkey: string | null;
  topic: string;
  topicKind: string;
  /** Заголовок темы, если автор его приложил. */
  title: string | null;
}

export function parseComment(event: NostrEvent): ParsedComment | null {
  if (event.kind !== KIND_COMMENT) return null;
  const topic = tagOf(event.tags, 'I') ?? tagOf(event.tags, 'i');
  if (!topic) return null;
  const topicKind = tagOf(event.tags, 'K') ?? tagOf(event.tags, 'k') ?? TOPIC_KIND_WEB;

  // Ответом считается только событие, чей i/e указывает на другой комментарий.
  let parentId: string | null = null;
  let parentPubkey: string | null = null;
  for (const tag of event.tags) {
    if (tag[0] !== 'e') continue;
    const id = tag[1];
    if (!id) continue;
    parentId = id;
    parentPubkey = tag[3] ?? null;
    break;
  }
  if (!parentPubkey && parentId) {
    const p = tagOf(event.tags, 'p');
    if (p) parentPubkey = p;
  }

  return {
    id: event.id,
    pubkey: event.pubkey,
    createdAt: event.created_at,
    content: event.content,
    parentId,
    parentPubkey,
    topic,
    topicKind,
    title: tagOf(event.tags, TOPIC_TITLE_TAG),
  };
}

function tagOf(tags: NostrTag[], name: string): string | null {
  for (const tag of tags) {
    if (tag[0] === name && typeof tag[1] === 'string') return tag[1];
  }
  return null;
}

/**
 * Фильтр для релеев: все комментарии к теме. Первым идёт точное совпадение по I,
 * вторым — по i, потому что не все релеи индексируют заглавные теги.
 */
export function topicFilters(topic: Topic, limit = 500): unknown[] {
  return [
    { kinds: [KIND_COMMENT], '#I': [topic.id], limit },
    { kinds: [KIND_COMMENT], '#i': [topic.id], limit },
  ];
}

/** Фильтр для «последних обсуждений»: любые комментарии, свежие сверху. */
export function recentFilters(limit = 300): unknown[] {
  return [{ kinds: [KIND_COMMENT], limit }];
}

/** Фильтр для профиля автора (kind 0, заменяемое событие). */
export function profileFilters(pubkeys: string[]): unknown[] {
  return [{ kinds: [0], authors: pubkeys.slice(0, 200) }];
}

/** Фильтр для графа подписок (kind 3, заменяемое событие). */
export function contactListFilters(pubkeys: string[]): unknown[] {
  return [{ kinds: [3], authors: pubkeys.slice(0, 200) }];
}
