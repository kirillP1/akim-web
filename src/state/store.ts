/**
 * Хранилище приложения: единственное место, где сходятся релеи, кэш, сеть
 * доверия и политика ранжирования.
 *
 * Компоненты интерфейса ничего не знают про WebSocket и PageRank — они подписываются
 * на изменения и читают готовые срезы. Это позволяет тестировать логику без DOM.
 */

import { KIND_COMMENT, KIND_CONTACT_LIST, KIND_PROFILE, type NostrEvent } from '../nostr/event';
import { verifyWork } from '../nostr/pow';
import { normaliseTopicUrl, type Topic } from '../lib/topic';
import { parseComment, contactListFilters, profileFilters, recentFilters, topicFilters, type ParsedComment } from '../nostr/comments';
import { RelayPool, type RelayState } from '../nostr/relay';
import { computeTrust, distanceOf, tierOf, trustOf, type TrustSnapshot, type TrustTier } from '../trust/graph';
import {
  DEFAULT_POLICY,
  checkAdmission,
  compareRanked,
  requiredDifficulty,
  type AdmissionResult,
  type PostingPolicy,
} from '../trust/policy';
import { EventCache } from '../storage/cache';
import { parseContactList, parseProfileContent, type Profile } from './session';

export const DEFAULT_RELAYS = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.primal.net',
  'wss://offchain.pub',
  'wss://nostr.mom',
];

const SETTINGS_KEY = 'akim-web.settings';

export type SortMode = 'trust' | 'newest' | 'oldest' | 'work';

export interface Settings {
  relays: string[];
  sort: SortMode;
  hideUntrusted: boolean;
  /** Показывать комментарии с недостаточной работой (помеченные). */
  showLowWork: boolean;
}

const DEFAULT_SETTINGS: Settings = {
  relays: DEFAULT_RELAYS,
  sort: 'trust',
  hideUntrusted: false,
  showLowWork: true,
};

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<Settings>;
    const relays = Array.isArray(parsed.relays)
      ? parsed.relays.filter((url): url is string => typeof url === 'string' && Boolean(RelayPool.normalise(url)))
      : DEFAULT_SETTINGS.relays;
    return {
      relays: relays.length > 0 ? Array.from(new Set(relays)) : DEFAULT_SETTINGS.relays,
      sort: parsed.sort === 'newest' || parsed.sort === 'oldest' || parsed.sort === 'work' ? parsed.sort : 'trust',
      hideUntrusted: parsed.hideUntrusted === true,
      showLowWork: parsed.showLowWork !== false,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: Settings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* приватный режим: настройки живут до перезагрузки */
  }
}

/** Комментарий с вычисленными свойствами для отображения. */
export interface CommentView {
  event: NostrEvent;
  parsed: ParsedComment;
  difficulty: number;
  required: number;
  standing: { trust: number; distance: number; tier: TrustTier };
  admission: AdmissionResult;
  score: number;
  replies: CommentView[];
}

interface AppState {
  ready: boolean;
  relays: RelayState[];
  profiles: Map<string, Profile>;
  /** Граф подписок, который уже загружен. */
  follows: Map<string, string[]>;
  trust: TrustSnapshot;
  /** Все комментарии: id → событие. */
  comments: Map<string, NostrEvent>;
  /** Индекс тема → множество id комментариев. */
  byTopic: Map<string, Set<string>>;
  /** Темы, которые уже запрашивались у релеев. */
  loadedTopics: Set<string>;
  loading: boolean;
  /** Ошибки, которые нужно показать пользователю. */
  lastError: string | null;
  cachedCount: number;
}

export type Listener = () => void;

export class Store {
  readonly cache = new EventCache();
  private readonly listeners = new Set<Listener>();
  private readonly pool: RelayPool;
  private readonly profilesInFlight = new Set<string>();
  private readonly topicsInFlight = new Map<string, Promise<void>>();
  private readonly contactListsRequested = new Set<string>();
  private readonly subscriptions = new Map<string, { close: () => void }>();
  private settings: Settings;
  private policy: PostingPolicy = DEFAULT_POLICY;
  private state: AppState;

  constructor(settings: Settings = loadSettings(), relayFactory?: (url: string) => WebSocket) {
    this.settings = settings;
    this.pool = new RelayPool(settings.relays, {
      ...(relayFactory ? { createSocket: relayFactory } : {}),
      onState: () => this.notify(),
    });
    this.state = {
      ready: false,
      relays: [],
      profiles: new Map(),
      follows: new Map(),
      trust: computeTrust({ root: null, follows: new Map() }),
      comments: new Map(),
      byTopic: new Map(),
      loadedTopics: new Set(),
      loading: false,
      lastError: null,
      cachedCount: 0,
    };

    this.pool.onEvent((event) => this.ingest(event));
    this.pool.onEose(() => this.notify());
  }

  getSettings(): Settings {
    return this.settings;
  }

  updateSettings(patch: Partial<Settings>): void {
    this.settings = { ...this.settings, ...patch };
    saveSettings(this.settings);
    this.recomputeTrust();
    this.notify();
  }

  getRelayStates(): RelayState[] {
    return this.pool.states();
  }

  getPool(): RelayPool {
    return this.pool;
  }

  get trust(): TrustSnapshot {
    return this.state.trust;
  }

  get profiles(): Map<string, Profile> {
    return this.state.profiles;
  }

  get follows(): Map<string, string[]> {
    return this.state.follows;
  }

  get isReady(): boolean {
    return this.state.ready;
  }

  get isLoading(): boolean {
    return this.state.loading;
  }

  get lastError(): string | null {
    return this.state.lastError;
  }

  get cachedCount(): number {
    return this.state.cachedCount;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  setError(message: string | null): void {
    this.state.lastError = message;
    this.notify();
  }

  /** Первичный запуск: соединения, кэш, стандартные подписки. */
  async start(): Promise<void> {
    this.pool.connect();
    this.pool.subscribe(recentFilters(200), undefined, 'recent');

    try {
      const cached = await this.cache.recent(400);
      for (const event of cached) this.ingest(event, { persist: false });
      this.state.cachedCount = await this.cache.count();
    } catch {
      this.state.cachedCount = 0;
    }

    this.state.ready = true;
    this.notify();
  }

  /** Загружает тему: сначала кэш, затем релеи. */
  async loadTopic(topic: Topic): Promise<void> {
    const existing = this.topicsInFlight.get(topic.id);
    if (existing) return existing;

    const task = (async () => {
      this.state.loading = true;
      this.notify();
      try {
        const cached = await this.cache.byTopic(topic.id);
        for (const event of cached) this.ingest(event, { persist: false });
      } catch {
        /* кэш недоступен — работаем с релеями */
      }

      if (!this.state.loadedTopics.has(topic.id)) {
        this.state.loadedTopics.add(topic.id);
        const handle = this.pool.subscribe(topicFilters(topic, 500), undefined, `topic:${topic.id}`);
        this.subscriptions.set(topic.id, handle);
      }
      this.state.loading = false;
      this.notify();
    })();

    this.topicsInFlight.set(topic.id, task);
    try {
      await task;
    } finally {
      this.topicsInFlight.delete(topic.id);
    }
  }

  unloadTopic(topicId: string): void {
    const handle = this.subscriptions.get(topicId);
    if (handle) {
      handle.close();
      this.subscriptions.delete(topicId);
    }
  }

  /**
   * Приём события. Проверка подписи уже выполнена пулом; здесь — только
   * классификация и запись в кэш.
   */
  ingest(event: NostrEvent, options: { persist?: boolean } = {}): void {
    if (event.kind === KIND_PROFILE) {
      const profile = parseProfileContent(event.content);
      const existing = this.state.profiles.get(event.pubkey);
      // Заменяемое событие: побеждает более новое (при равенстве — меньший id).
      if (!existing || (event.created_at >= (this.profileTimes.get(event.pubkey) ?? 0))) {
        this.profileTimes.set(event.pubkey, event.created_at);
        this.state.profiles.set(event.pubkey, profile);
      }
      return;
    }

    if (event.kind === KIND_CONTACT_LIST) {
      const follows = parseContactList(event);
      const previousTime = this.contactTimes.get(event.pubkey) ?? 0;
      if (event.created_at >= previousTime) {
        this.contactTimes.set(event.pubkey, event.created_at);
        this.state.follows.set(event.pubkey, follows);
        this.recomputeTrust();
      }
      return;
    }

    if (event.kind !== KIND_COMMENT) return;
    const parsed = parseComment(event);
    if (!parsed) return;
    const topic = normaliseTopicUrl(parsed.topic);
    if (!topic) return;

    if (this.state.comments.has(event.id)) {
      // Дубликат: обновлять нечего, но профиль автора мог ещё не запрашиваться.
      this.requestProfile(event.pubkey);
      return;
    }

    this.state.comments.set(event.id, event);
    let bucket = this.state.byTopic.get(topic.id);
    if (!bucket) {
      bucket = new Set();
      this.state.byTopic.set(topic.id, bucket);
    }
    bucket.add(event.id);
    this.requestProfile(event.pubkey);

    if (options.persist !== false) {
      void this.cache.put(event, topic.id).then(async () => {
        this.state.cachedCount = await this.cache.count().catch(() => this.state.cachedCount);
        this.notify();
      });
    }
    this.notify();
  }

  private readonly profileTimes = new Map<string, number>();
  private readonly contactTimes = new Map<string, number>();

  private readonly profilesQueued = new Set<string>();
  private profileFlushScheduled = false;

  /** Подтягивает профили авторов: копит запросы и отправляет одним пакетом. */
  requestProfile(pubkey: string): void {
    if (this.state.profiles.has(pubkey) || this.profilesInFlight.has(pubkey)) return;
    this.profilesQueued.add(pubkey);
    if (this.profileFlushScheduled) return;
    this.profileFlushScheduled = true;
    setTimeout(() => {
      this.profileFlushScheduled = false;
      const batch = Array.from(this.profilesQueued).filter((key) => !this.state.profiles.has(key)).slice(0, 200);
      this.profilesQueued.clear();
      if (batch.length === 0) return;
      for (const key of batch) this.profilesInFlight.add(key);
      const subId = `profiles-${Math.random().toString(36).slice(2, 8)}`;
      const handle = this.pool.subscribe(profileFilters(batch), undefined, subId);
      // Подписка закрывается, как только релеи сообщили конец сохранённых событий,
      // или по таймауту: держать её открытой незачем, профили заменяемые.
      const stop = setTimeout(() => handle.close(), 6000);
      const off = this.pool.onEose((id) => {
        if (id !== subId) return;
        clearTimeout(stop);
        off();
        handle.close();
      });
    }, 40);
  }

  /**
   * Загружает сеть доверия в два шага по графу подписок: сначала ваши контакты,
   * затем их контакты. Больше двух шагов даёт мало пользы и много трафика.
   */
  async loadTrustNetwork(seed: string[], depth = 2): Promise<void> {
    const queue = new Set<string>();
    for (const key of seed) queue.add(key);
    let level = Array.from(queue);
    const seen = new Set<string>();

    for (let step = 0; step < depth && level.length > 0; step += 1) {
      const batch = level.filter((key) => !seen.has(key) && !this.contactListsRequested.has(key)).slice(0, 400);
      if (batch.length === 0) break;
      for (const key of batch) {
        seen.add(key);
        this.contactListsRequested.add(key);
      }
      const subId = `contacts-${step}-${Math.random().toString(36).slice(2, 8)}`;
      const handle = this.pool.subscribe(contactListFilters(batch), undefined, subId);
      await this.waitForContacts(batch, 4000);
      handle.close();

      const nextLevel: string[] = [];
      for (const key of batch) {
        for (const follow of this.state.follows.get(key) ?? []) {
          if (!seen.has(follow)) nextLevel.push(follow);
        }
      }
      level = Array.from(new Set(nextLevel)).slice(0, 1200);
    }
    this.recomputeTrust();
  }

  /** Ждёт, пока придут списки подписок для набора ключей (или истечёт таймаут). */
  private waitForContacts(pubkeys: string[], timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const started = Date.now();
      const check = (): void => {
        const ready = pubkeys.every((key) => this.state.follows.has(key));
        if (ready || Date.now() - started > timeoutMs) {
          resolve();
          return;
        }
        setTimeout(check, 150);
      };
      check();
    });
  }

  /** Пересчитывает доверие от текущего корня (вашего ключа). */
  recomputeTrust(root: string | null = this.currentRoot): void {
    if (root) this.currentRoot = root;
    const follows = new Map<string, Iterable<string>>();
    for (const [author, list] of this.state.follows) follows.set(author, list);
    if (this.currentRoot) {
      const own = this.state.follows.get(this.currentRoot) ?? [];
      follows.set(this.currentRoot, own);
    }
    this.state.trust = computeTrust({ root: this.currentRoot, follows });
    this.notify();
  }

  private currentRoot: string | null = null;

  setRoot(pubkey: string | null): void {
    this.currentRoot = pubkey;
    this.recomputeTrust(pubkey);
  }

  get root(): string | null {
    return this.currentRoot;
  }

  /** Задать список подписок текущего пользователя локально (до ответа релеев). */
  setOwnFollows(pubkey: string, follows: string[]): void {
    this.state.follows.set(pubkey, follows);
    this.contactTimes.set(pubkey, Math.floor(Date.now() / 1000));
    this.recomputeTrust(pubkey);
  }

  /** Все комментарии темы, уже приведённые к дереву и отсортированные. */
  topicTree(topic: Topic): CommentView[] {
    const views: CommentView[] = [];
    for (const view of this.collectTopicViews(topic)) views.push(view);
    return this.orderTree(views);
  }

  /** Плоский список комментариев темы (без учёта текущих фильтров отображения). */
  collectTopicViews(topic: Topic): CommentView[] {
    const ids = this.state.byTopic.get(topic.id);
    if (!ids) return [];
    const views: CommentView[] = [];
    for (const id of ids) {
      const event = this.state.comments.get(id);
      if (!event) continue;
      const parsed = parseComment(event);
      if (!parsed) continue;
      views.push(this.viewOf(event, parsed));
    }
    return views;
  }

  private viewOf(event: NostrEvent, parsed: ParsedComment): CommentView {
    const difficulty = verifyWork(event, 0) ?? 0;
    const required = requiredDifficulty(this.state.trust, event.pubkey, this.policy);
    const trust = trustOf(this.state.trust, event.pubkey);
    const distance = distanceOf(this.state.trust, event.pubkey);
    return {
      event,
      parsed,
      difficulty,
      required,
      standing: { trust, distance, tier: tierOf(trust, distance) },
      admission: checkAdmission(this.state.trust, event, difficulty, this.policy),
      score: trust,
      replies: [],
    };
  }

  /** Строит дерево и применяет фильтры отображения. */
  private orderTree(views: CommentView[]): CommentView[] {
    const byId = new Map(views.map((view) => [view.event.id, view]));
    const roots: CommentView[] = [];
    const orphans: CommentView[] = [];

    for (const view of views) {
      const parentId = view.parsed.parentId;
      const parent = parentId ? byId.get(parentId) : undefined;
      if (parent) parent.replies.push(view);
      else if (parentId) orphans.push(view);
      else roots.push(view);
    }

    const visible = (view: CommentView): boolean => {
      if (this.settings.hideUntrusted && view.standing.tier === 'unknown') return false;
      if (!this.settings.showLowWork && !view.admission.accepted) return false;
      return true;
    };

    const walk = (list: CommentView[]): CommentView[] =>
      list
        .filter(visible)
        .sort((left, right) => this.compareViews(left, right))
        .map((view) => ({ ...view, replies: walk(view.replies) }));

    // Ответы без пришедшего родителя показываем в корне: терять текст нельзя.
    return walk(roots.concat(orphans));
  }

  /** Сколько всего комментариев в теме (включая скрытые фильтрами). */
  topicCount(topic: Topic): number {
    return this.state.byTopic.get(topic.id)?.size ?? 0;
  }

  /** Статистика для страницы «как это работает» и профиля. */
  stats(): { comments: number; topics: number; authors: number; trusted: number } {
    const authors = new Set<string>();
    for (const event of this.state.comments.values()) authors.add(event.pubkey);
    let trusted = 0;
    for (const author of authors) {
      if (trustOf(this.state.trust, author) > 0) trusted += 1;
    }
    return {
      comments: this.state.comments.size,
      topics: this.state.byTopic.size,
      authors: authors.size,
      trusted,
    };
  }

  private compareViews(left: CommentView, right: CommentView): number {
    const mode = this.settings.sort;
    if (mode === 'newest') return right.event.created_at - left.event.created_at || (left.event.id < right.event.id ? -1 : 1);
    if (mode === 'oldest') return left.event.created_at - right.event.created_at || (left.event.id < right.event.id ? -1 : 1);
    if (mode === 'work') return right.difficulty - left.difficulty || right.event.created_at - left.event.created_at;
    return compareRanked(
      {
        difficulty: left.difficulty,
        createdAt: left.event.created_at,
        trust: left.standing.trust,
        distance: left.standing.distance,
        id: left.event.id,
      },
      {
        difficulty: right.difficulty,
        createdAt: right.event.created_at,
        trust: right.standing.trust,
        distance: right.standing.distance,
        id: right.event.id,
      },
    );
  }

  /** Список обсуждаемых тем из уже собранных комментариев. */
  topics(): Array<{ topic: Topic; title: string | null; count: number; lastAt: number }> {
    const result: Array<{ topic: Topic; title: string | null; count: number; lastAt: number }> = [];
    for (const [topicId, ids] of this.state.byTopic) {
      const topic = normaliseTopicUrl(topicId);
      if (!topic) continue;
      let title: string | null = null;
      let lastAt = 0;
      for (const id of ids) {
        const event = this.state.comments.get(id);
        if (!event) continue;
        if (event.created_at > lastAt) lastAt = event.created_at;
        const parsed = parseComment(event);
        if (!title && parsed?.title) title = parsed.title;
      }
      if (title) {
        // Заголовок берём из самого раннего события, где он был указан.
        for (const id of ids) {
          const event = this.state.comments.get(id);
          const parsed = event ? parseComment(event) : null;
          if (parsed?.title && event && event.created_at <= lastAt) title = parsed.title;
        }
      }
      result.push({ topic, title, count: ids.size, lastAt });
    }
    return result.sort((left, right) => right.lastAt - left.lastAt);
  }

  commentsByAuthor(pubkey: string): CommentView[] {
    const views: CommentView[] = [];
    for (const event of this.state.comments.values()) {
      if (event.pubkey !== pubkey) continue;
      const parsed = parseComment(event);
      if (!parsed) continue;
      const difficulty = verifyWork(event, 0) ?? 0;
      const trust = trustOf(this.state.trust, pubkey);
      const distance = distanceOf(this.state.trust, pubkey);
      views.push({
        event,
        parsed,
        difficulty,
        required: requiredDifficulty(this.state.trust, pubkey, this.policy),
        standing: { trust, distance, tier: tierOf(trust, distance) },
        admission: checkAdmission(this.state.trust, event, difficulty, this.policy),
        score: 0,
        replies: [],
      });
    }
    return views.sort((left, right) => right.event.created_at - left.event.created_at);
  }

  /** Публикует комментарий, уже прошедший майнинг. */
  async publish(event: NostrEvent): Promise<{ ok: boolean; accepted: number; total: number }> {
    this.ingest(event);
    const report = await this.pool.publish(event);
    await this.cache.put(event, normaliseTopicUrl(parseComment(event)?.topic ?? '')?.id ?? null).catch(() => undefined);
    if (!report.ok) {
      this.setError('Ни один релей не принял комментарий. Проверьте соединение.');
    }
    return { ok: report.ok, accepted: report.accepted, total: report.total };
  }

  stop(): void {
    for (const handle of this.subscriptions.values()) handle.close();
    this.subscriptions.clear();
    this.pool.close();
  }
}
