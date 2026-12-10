import { distinctRelays } from '../lib/relay-url';
import { normaliseTopicUrl, type Topic } from '../lib/topic';
import { parseComment, profileFilters, topicFilters, type ParsedComment } from '../nostr/comments';
import { isNewerEvent, KIND_COMMENT, KIND_PROFILE, KIND_REACTION, verifyEvent, type NostrEvent } from '../nostr/event';
import { verifyWork } from '../nostr/pow';
import { parseReaction, type Vote } from '../nostr/reactions';
import { compareCounterpartyCounts, type CounterpartySource } from '../trust/counterparties';
import type { EventStorage, EventTransport, RelayState, SubscriptionHandle } from './ports';
import { parseProfileContent, type Profile } from './session';

const PROFILE_QUERY_MS = 60_000;
const COUNTERPARTY_CACHE_MS = 5 * 60_000;
const REACTION_BATCH_SIZE = 50;

export type SortMode = 'trust' | 'newest' | 'oldest' | 'work';

export interface OpenedTopic {
  url: string;
  title: string;
}

export interface Settings {
  relays: string[];
  sort: SortMode;
  openedTopics?: OpenedTopic[];
}

export interface CommentView {
  event: NostrEvent;
  parsed: ParsedComment;
  difficulty: number;
  counterparties: number | null;
  replies: CommentView[];
}

interface Reaction {
  event: NostrEvent;
  vote: Vote;
}

interface CounterpartyResult {
  count: number | null;
  expiresAt: number;
}

interface StoreAdapters {
  relay: EventTransport;
  cache: EventStorage;
  counterpartySource?: CounterpartySource;
  saveSettings?: (settings: Settings) => void;
}

export class Store {
  readonly profiles = new Map<string, Profile>();
  private readonly profileEvents = new Map<string, NostrEvent>();
  private readonly comments = new Map<string, NostrEvent>();
  private readonly byTopic = new Map<string, Set<string>>();
  private readonly reactions = new Map<string, Map<string, Reaction>>();
  private readonly listeners = new Set<() => void>();
  private readonly publishing = new Set<string>();
  private readonly profilesQueued = new Set<string>();
  private readonly profileQueriedAt = new Map<string, number>();
  private readonly profileQueries = new Map<SubscriptionHandle, ReturnType<typeof setTimeout>>();
  private readonly counterpartyResults = new Map<string, CounterpartyResult>();
  private readonly counterpartyRequests = new Map<string, Promise<void>>();
  private readonly reactionSubscriptions: Array<{ count: number; handle: SubscriptionHandle }> = [];
  private profileTimer: ReturnType<typeof setTimeout> | undefined;
  private reactionTimer: ReturnType<typeof setTimeout> | undefined;
  private activeTopic: string | null = null;
  private topicSubscription: SubscriptionHandle | undefined;
  private settings: Settings;
  cachedCount = 0;
  isLoading = false;
  isReady = false;

  constructor(settings: Settings, private readonly adapters: StoreAdapters) {
    this.settings = { ...settings, relays: distinctRelays(settings.relays) };
    this.pool.onState(() => this.notify());
    this.pool.onEvent((event) => {
      if (!this.publishing.has(event.id)) this.ingest(event, { relayTopic: this.activeTopic });
    });
  }

  private get pool(): EventTransport {
    return this.adapters.relay;
  }

  private get cache(): EventStorage {
    return this.adapters.cache;
  }

  getSettings(): Settings {
    return this.settings;
  }

  updateSettings(patch: Partial<Settings>): void {
    if (patch.relays) {
      const relays = distinctRelays(patch.relays);
      for (const previous of this.settings.relays) {
        if (!relays.includes(previous)) this.pool.removeRelay(previous);
      }
      for (const url of relays) this.pool.addAndConnect(url);
      patch = { ...patch, relays };
    }
    this.settings = { ...this.settings, ...patch };
    this.adapters.saveSettings?.(this.settings);
    this.notify();
  }

  getRelayStates(): RelayState[] {
    return this.pool.states();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  async start(): Promise<void> {
    this.pool.connect();
    try {
      const visited = new Set(this.topics().map(({ url }) => url));
      this.restoreCached((await this.cache.recent(400)).filter((event) => {
        if (event.kind === KIND_REACTION) return true;
        const parsed = parseComment(event);
        const topic = parsed && normaliseTopicUrl(parsed.topic);
        return Boolean(topic && visited.has(topic.id));
      }));
      this.cachedCount = await this.cache.count();
    } catch {
      /* Релеи доступны и без локального кэша. */
    }
    this.isReady = true;
    this.notify();
  }

  async loadTopic(topic: Topic): Promise<void> {
    if (this.activeTopic === topic.id) return;
    this.unloadTopic();
    this.activeTopic = topic.id;
    this.isLoading = true;
    this.rememberTopic(topic);
    this.topicSubscription = this.pool.subscribe(topicFilters(topic, 500));
    this.scheduleReactionSubscriptions();
    try {
      this.restoreCached(await this.cache.byTopic(topic.id));
      if (this.activeTopic === topic.id) {
        for (const id of this.byTopic.get(topic.id) ?? []) {
          const author = this.comments.get(id)?.pubkey;
          if (author) this.requestProfile(author);
        }
      }
    } catch {
      /* Релеи доступны и без локального кэша. */
    } finally {
      if (this.activeTopic === topic.id) this.isLoading = false;
      this.notify();
    }
  }

  unloadTopic(): void {
    this.topicSubscription?.close();
    this.topicSubscription = undefined;
    clearTimeout(this.reactionTimer);
    this.reactionTimer = undefined;
    for (const { handle } of this.reactionSubscriptions) handle.close();
    this.reactionSubscriptions.length = 0;
    this.activeTopic = null;
    this.isLoading = false;
  }

  private restoreCached(events: NostrEvent[]): void {
    for (const event of events) if (event.kind === KIND_COMMENT) this.ingest(event, { persist: false });
    for (const event of events) if (event.kind === KIND_REACTION) this.ingest(event, { persist: false });
  }

  /** На входе уже проверены ID и подпись события. */
  ingest(
    event: NostrEvent,
    { persist = true, relayTopic }: { persist?: boolean; relayTopic?: string | null } = {},
  ): void {
    if (event.kind === KIND_PROFILE) {
      if (!isNewerEvent(event, this.profileEvents.get(event.pubkey))) return;
      this.profileEvents.set(event.pubkey, event);
      this.profiles.set(event.pubkey, parseProfileContent(event.content));
      if (persist) void this.cache.setMeta('profile:' + event.pubkey, event).catch(() => undefined);
      void this.requestCounterpartyCount(event.pubkey);
      this.notify();
      return;
    }

    if (event.kind === KIND_REACTION) {
      const reaction = parseReaction(event);
      if (!reaction) return;
      const comment = this.comments.get(reaction.commentId);
      const topic = comment && parseComment(comment)?.topic;
      const topicId = topic && normaliseTopicUrl(topic)?.id;
      if (!topicId || (relayTopic !== undefined && topicId !== relayTopic)) return;
      const byAuthor = this.reactions.get(reaction.commentId) ?? new Map<string, Reaction>();
      if (!isNewerEvent(event, byAuthor.get(event.pubkey)?.event)) return;
      byAuthor.set(event.pubkey, { event, vote: reaction.vote });
      this.reactions.set(reaction.commentId, byAuthor);
      if (persist) this.cacheEvent(event, topicId);
      this.notify();
      return;
    }

    if (event.kind !== KIND_COMMENT || this.comments.has(event.id)) return;
    const parsed = parseComment(event);
    const topic = parsed && normaliseTopicUrl(parsed.topic);
    if (!topic || (relayTopic !== undefined && topic.id !== relayTopic)) return;

    this.comments.set(event.id, event);
    const bucket = this.byTopic.get(topic.id) ?? new Set<string>();
    bucket.add(event.id);
    this.byTopic.set(topic.id, bucket);
    if (this.activeTopic === topic.id) {
      this.requestProfile(event.pubkey);
      this.scheduleReactionSubscriptions();
    }
    if (persist) this.cacheEvent(event, topic.id);
    this.notify();
  }

  private cacheEvent(event: NostrEvent, topic: string): void {
    void this.cache.put(event, topic).then(async () => {
      this.cachedCount = await this.cache.count();
    }).catch(() => undefined);
  }

  profileEvent(author: string): NostrEvent | undefined {
    return this.profileEvents.get(author);
  }

  async loadSavedProfile(author: string): Promise<void> {
    try {
      const event = await this.cache.getMeta<NostrEvent>('profile:' + author);
      if (event && event.kind === KIND_PROFILE && event.pubkey === author && verifyEvent(event)) {
        this.ingest(event, { persist: false });
      }
    } catch {
      /* Профиль всё равно будет запрошен с релеев. */
    }
  }

  requestProfile(author: string): void {
    void this.requestCounterpartyCount(author);
    if (Date.now() - (this.profileQueriedAt.get(author) ?? 0) < PROFILE_QUERY_MS) return;
    this.profilesQueued.add(author);
    if (this.profileTimer !== undefined) return;
    this.profileTimer = setTimeout(() => this.flushProfileQueries(), 40);
  }

  private flushProfileQueries(): void {
    this.profileTimer = undefined;
    const queued = Array.from(this.profilesQueued);
    this.profilesQueued.clear();
    for (let offset = 0; offset < queued.length; offset += 200) {
      const batch = queued.slice(offset, offset + 200);
      for (const author of batch) this.profileQueriedAt.set(author, Date.now());
      const handle = this.pool.subscribe(profileFilters(batch));
      this.profileQueries.set(handle, setTimeout(() => {
        handle.close();
        this.profileQueries.delete(handle);
        for (const author of batch) {
          if (!this.profiles.has(author)) this.profileQueriedAt.delete(author);
        }
      }, 7000));
    }
  }

  counterparties(author: string): number | null {
    const did = this.profiles.get(author)?.agentDid;
    return did ? this.counterpartyResults.get(this.counterpartyKey(did, author))?.count ?? null : null;
  }

  async refreshCounterparties(): Promise<void> {
    this.counterpartyResults.clear();
    await Promise.all([...this.profiles.keys()].map((author) => this.requestCounterpartyCount(author)));
    this.notify();
  }

  private counterpartyKey(did: string, author: string): string {
    return did + '/' + author;
  }

  private async requestCounterpartyCount(author: string): Promise<void> {
    const did = this.profiles.get(author)?.agentDid;
    if (!did || !this.adapters.counterpartySource) return;
    const key = this.counterpartyKey(did, author);
    if ((this.counterpartyResults.get(key)?.expiresAt ?? 0) > Date.now()) return;
    const pending = this.counterpartyRequests.get(key);
    if (pending) return pending;
    const task = this.adapters.counterpartySource.count(did, author).catch(() => null).then((count) => {
      this.counterpartyResults.set(key, { count, expiresAt: Date.now() + COUNTERPARTY_CACHE_MS });
      this.notify();
    });
    this.counterpartyRequests.set(key, task);
    await task;
    this.counterpartyRequests.delete(key);
  }

  private scheduleReactionSubscriptions(): void {
    if (this.reactionTimer !== undefined) return;
    this.reactionTimer = setTimeout(() => {
      this.reactionTimer = undefined;
      if (!this.activeTopic) return;
      const ids = [...(this.byTopic.get(this.activeTopic) ?? [])];
      for (let offset = 0; offset < ids.length; offset += REACTION_BATCH_SIZE) {
        const batch = ids.slice(offset, offset + REACTION_BATCH_SIZE);
        const index = offset / REACTION_BATCH_SIZE;
        const previous = this.reactionSubscriptions[index];
        if (previous?.count === batch.length) continue;
        previous?.handle.close();
        this.reactionSubscriptions[index] = {
          count: batch.length,
          handle: this.pool.subscribe([{ kinds: [KIND_REACTION], '#e': batch }]),
        };
      }
    }, 60);
  }

  comment(id: string): NostrEvent | undefined {
    return this.comments.get(id);
  }

  reaction(commentId: string, author: string): Reaction | undefined {
    return this.reactions.get(commentId)?.get(author);
  }

  reactionCounts(commentId: string): { likes: number; dislikes: number } {
    let likes = 0;
    let dislikes = 0;
    for (const { vote } of this.reactions.get(commentId)?.values() ?? []) {
      if (vote === '+') likes += 1;
      else dislikes += 1;
    }
    return { likes, dislikes };
  }

  collectTopicViews(topic: Topic): CommentView[] {
    const views: CommentView[] = [];
    for (const id of this.byTopic.get(topic.id) ?? []) {
      const event = this.comments.get(id);
      const parsed = event && parseComment(event);
      if (event && parsed) views.push(this.viewOf(event, parsed));
    }
    return views;
  }

  private viewOf(event: NostrEvent, parsed: ParsedComment): CommentView {
    return {
      event, parsed,
      difficulty: verifyWork(event, 0) ?? 0,
      counterparties: this.counterparties(event.pubkey),
      replies: [],
    };
  }

  topicTree(topic: Topic): CommentView[] {
    const views = this.collectTopicViews(topic);
    const byId = new Map(views.map((view) => [view.event.id, view]));
    const roots: CommentView[] = [];
    for (const view of views) {
      const parent = view.parsed.parentId && byId.get(view.parsed.parentId);
      if (parent) parent.replies.push(view);
      else roots.push(view);
    }
    const order = (list: CommentView[]): CommentView[] => list
      .sort((left, right) => this.compareViews(left, right))
      .map((view) => ({ ...view, replies: order(view.replies) }));
    return order(roots);
  }

  private compareViews(left: CommentView, right: CommentView): number {
    const newest = right.event.created_at - left.event.created_at;
    const byId = left.event.id.localeCompare(right.event.id);
    switch (this.settings.sort) {
      case 'oldest': return -newest || byId;
      case 'newest': return newest || byId;
      case 'work': return right.difficulty - left.difficulty || newest || byId;
      case 'trust': return compareCounterpartyCounts(left.counterparties, right.counterparties) || newest || byId;
    }
  }

  topicCount(topic: Topic): number {
    return this.byTopic.get(topic.id)?.size ?? 0;
  }

  stats(): { comments: number; topics: number; authors: number } {
    return {
      comments: this.comments.size,
      topics: this.topics().length,
      authors: new Set([...this.comments.values()].map(({ pubkey }) => pubkey)).size,
    };
  }

  topics(): readonly OpenedTopic[] {
    return this.settings.openedTopics ?? [];
  }

  rememberTopic(topic: Topic, title?: string): void {
    const topics = this.topics();
    const saved = topics.find(({ url }) => url === topic.id);
    const name = title?.trim().slice(0, 100) || saved?.title || '';
    if (topics[0] === saved && saved?.title === name) return;
    this.updateSettings({
      openedTopics: [{ url: topic.id, title: name }, ...topics.filter(({ url }) => url !== topic.id)],
    });
  }

  topicTitle(topic: Topic): string | null {
    const title = this.topics().find(({ url }) => url === topic.id)?.title;
    if (title) return title;
    let first: NostrEvent | undefined;
    let publishedTitle: string | null = null;
    for (const id of this.byTopic.get(topic.id) ?? []) {
      const event = this.comments.get(id);
      if (!event || (first && isNewerEvent(event, first))) continue;
      const candidate = parseComment(event)?.title;
      if (!candidate) continue;
      first = event;
      publishedTitle = candidate;
    }
    return publishedTitle;
  }

  commentsByAuthor(pubkey: string): CommentView[] {
    const views: CommentView[] = [];
    for (const event of this.comments.values()) {
      if (event.pubkey !== pubkey) continue;
      const parsed = parseComment(event);
      if (parsed) views.push(this.viewOf(event, parsed));
    }
    return views.sort((left, right) => right.event.created_at - left.event.created_at);
  }

  async publish(event: NostrEvent): ReturnType<EventTransport['publish']> {
    this.publishing.add(event.id);
    try {
      const report = await this.pool.publish(event);
      if (report.ok) this.ingest(event);
      return report;
    } finally {
      this.publishing.delete(event.id);
    }
  }

  stop(): void {
    this.unloadTopic();
    clearTimeout(this.profileTimer);
    for (const [handle, timer] of this.profileQueries) {
      clearTimeout(timer);
      handle.close();
    }
    this.profileQueries.clear();
    this.pool.close();
  }
}
