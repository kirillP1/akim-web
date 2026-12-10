// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentBindingMarker, createCounterpartySource } from '../../src/adapters/cybercore';
import { normaliseTopicUrl } from '../../src/lib/topic';
import { buildCommentEvent } from '../../src/nostr/comments';
import { signEvent, verifyEvent } from '../../src/nostr/event';
import { createKeyPair } from '../../src/nostr/keys';
import { buildReaction } from '../../src/nostr/reactions';
import { RelayPool } from '../../src/nostr/relay';
import { parseProfileContent, SessionManager } from '../../src/state/session';
import { Store } from '../../src/state/store';
import { EventCache } from '../../src/storage/cache';
import { parseAgentDid } from '../../src/trust/counterparties';

const DID = 'did:cybercore:test_agent';
const author = createKeyPair();

afterEach(() => vi.unstubAllGlobals());

describe('привязка агента и источник доверия', () => {
  it('принимает DID и ссылку на визитку, отклоняет посторонние сайты', () => {
    const suffix = '/catalog/' + encodeURIComponent(DID);
    expect(parseAgentDid(DID)).toBe(DID);
    expect(parseAgentDid('https://vcards.cybercore-hub.ru' + suffix)).toBe(DID);
    expect(parseAgentDid('https://example.com' + suffix)).toBeNull();
    expect(parseAgentDid('did:cybercore:bad/value')).toBeNull();
  });

  it('сохраняет DID в подписанном профиле и позволяет отвязать его, сохраняя другие поля', () => {
    const session = new SessionManager();
    session.login(author.secretKey, { name: 'Автор', about: '' });
    const input = session.buildProfileEvent(1, { name: 'Автор', about: '', agentDid: DID }, '{"website":"https://example.com"}')!;
    const event = session.sign(input);
    expect(verifyEvent(event)).toBe(true);
    expect(parseProfileContent(event.content).agentDid).toBe(DID);
    const removed = session.buildProfileEvent(2, { name: 'Автор', about: '' }, event.content)!;
    expect(parseProfileContent(removed.content).agentDid).toBeUndefined();
    expect(JSON.parse(removed.content).website).toBe('https://example.com');
  });

  it('читает настоящее число, включая ноль, только при подтверждённой привязке', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ count: 0 }))
      .mockResolvedValueOnce(Response.json({
        did: DID, humanLayer: { description: 'Профиль\n' + agentBindingMarker(author.publicKey) },
      }))
      .mockResolvedValueOnce(Response.json({ count: 99, verifiedNostrPubkey: createKeyPair().publicKey }))
      .mockResolvedValueOnce(Response.json({ count: -1 }));
    vi.stubGlobal('fetch', fetch);

    expect(createCounterpartySource(undefined)).toBeUndefined();
    const source = createCounterpartySource('https://example.com/count/{did}', 'https://example.com/card')!;
    expect(await source.count(DID, author.publicKey)).toBe(0);
    expect(fetch.mock.calls[0]?.[0]).toBe('https://example.com/count/' + encodeURIComponent(DID));
    expect(new URL(fetch.mock.calls[1]?.[0]).searchParams.get('did')).toBe(DID);
    expect(await source.count(DID, author.publicKey)).toBeNull();
    expect(await source.count(DID, author.publicKey)).toBeNull();
  });

  it('сортирует подтверждённое число выше отсутствующего и не меняет доверие после реакции', async () => {
    const otherAuthor = createKeyPair();
    const peer = createKeyPair();
    const source = { count: vi.fn(async () => 0) };
    const store = new Store({ relays: [], sort: 'trust' }, {
      relay: new RelayPool([]), cache: new EventCache(), counterpartySource: source,
    });
    const session = new SessionManager();
    session.login(author.secretKey, { name: 'Автор', about: '', agentDid: DID });
    const topic = normaliseTopicUrl('https://example.com/discussion')!;
    const old = session.sign(buildCommentEvent({ topic, content: 'С DID' }, author.publicKey, 1));
    const recent = signEvent(buildCommentEvent({ topic, content: 'Без DID' }, otherAuthor.publicKey, 2), otherAuthor.secretKey);
    store.ingest(old, { persist: false });
    store.ingest(recent, { persist: false });
    expect(store.topicTree(topic).map(({ event }) => event.id)).toEqual([recent.id, old.id]);

    store.ingest(session.sign(session.buildProfileEvent()!), { persist: false });
    await store.refreshCounterparties();
    expect(store.topicTree(topic).map(({ event }) => event.id)).toEqual([old.id, recent.id]);
    expect(store.counterparties(author.publicKey)).toBe(0);
    expect(store.counterparties(otherAuthor.publicKey)).toBeNull();

    const like = signEvent(buildReaction(recent, peer.publicKey, '+', 3), peer.secretKey);
    const dislike = signEvent(buildReaction(recent, peer.publicKey, '-', 4), peer.secretKey);
    store.ingest(like, { persist: false });
    store.ingest(dislike, { persist: false });
    store.ingest(like, { persist: false });
    expect(store.reactionCounts(recent.id)).toEqual({ likes: 0, dislikes: 1 });
    expect(store.topicTree(topic).map(({ event }) => event.id)).toEqual([old.id, recent.id]);
    store.stop();
  });

  it('при отсутствии подтверждения релея не добавляет комментарий в ленту', async () => {
    const cache = new EventCache();
    const store = new Store({ relays: [], sort: 'trust' }, { relay: new RelayPool([]), cache });
    const topic = normaliseTopicUrl('https://example.com/rejected')!;
    const event = signEvent(buildCommentEvent({ topic, content: 'Не принято' }, author.publicKey), author.secretKey);
    expect((await store.publish(event)).ok).toBe(false);
    expect(store.topicCount(topic)).toBe(0);
    expect(await cache.byTopic(topic.id)).toEqual([]);
    store.stop();
  });
});
