import { isHex32 } from '../lib/hex';
import { KIND_REACTION, type NostrEvent, type UnsignedEvent } from './event';

export type Vote = '+' | '-';

export function buildReaction(
  comment: NostrEvent, author: string, vote: Vote, createdAt: number,
): UnsignedEvent {
  return {
    kind: KIND_REACTION,
    pubkey: author,
    created_at: createdAt,
    content: vote,
    tags: [['e', comment.id], ['p', comment.pubkey], ['k', String(comment.kind)]],
  };
}

export function parseReaction(event: NostrEvent): { commentId: string; vote: Vote } | null {
  if (event.kind !== KIND_REACTION) return null;
  if (event.content !== '+' && event.content !== '-' && event.content !== '') return null;
  const commentId = event.tags.slice().reverse().find((tag) => tag[0] === 'e')?.[1];
  if (!commentId || !isHex32(commentId)) return null;
  return { commentId, vote: event.content === '-' ? '-' : '+' };
}
