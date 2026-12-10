/**
 * Клиент релеев Nostr (NIP-01): пул WebSocket-соединений, подписки, публикация.
 *
 * Правила, которые здесь соблюдаются:
 *  - одно соединение на релей, все подписки мультиплексируются по нему;
 *  - входящие события проходят криптографическую проверку до попадания в кэш;
 *  - событие считается опубликованным, только если хотя бы один релей ответил OK;
 *  - при разрыве — экспоненциальная задержка и восстановление подписок;
 *  - публикации идут параллельно, ожидание ответов ограничено таймаутом.
 */

import { verifyEvent, type NostrEvent } from './event';
import { MAX_RELAYS, normaliseRelayUrl } from '../lib/relay-url';
import type { EventTransport, PublishAck, PublishReport, RelayState, SubscriptionHandle } from '../state/ports';

export type RelayEvent = (event: NostrEvent, relay: string) => void;

export interface RelayPoolOptions {
  /** Фабрика WebSocket — подменяется в тестах. */
  createSocket?: (url: string) => WebSocket;
  /** Ограничение одновременных соединений (браузер режет ~200). */
  maxRelays?: number;
  /** Время ожидания EOSE по умолчанию. */
  eoseTimeoutMs?: number;
  onState?: (state: RelayState) => void;
}

const RECONNECT_BASE_MS = 800;
const RECONNECT_MAX_MS = 30_000;
const SOCKET_TIMEOUT_MS = 12_000;

export class RelayPool implements EventTransport {
  private readonly relays = new Map<string, RelayState>();
  private readonly sockets = new Map<string, WebSocket>();
  private readonly subscriptions = new Map<string, { filters: unknown[]; relays: Set<string>; allRelays: boolean }>();
  private readonly eventHandlers = new Set<RelayEvent>();
  private readonly stateHandlers = new Set<(state: RelayState) => void>();
  private readonly eoseHandlers = new Set<(subId: string, relay: string) => void>();
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly options: RelayPoolOptions;
  private closed = false;

  constructor(relayUrls: Iterable<string>, options: RelayPoolOptions = {}) {
    this.options = options;
    for (const url of relayUrls) this.addRelay(url);
  }

  static normalise(url: string): string | null {
    return normaliseRelayUrl(url);
  }

  addRelay(url: string): boolean {
    const normalised = normaliseRelayUrl(url);
    if (!normalised) return false;
    if (this.relays.has(normalised)) return false;
    if (this.relays.size >= (this.options.maxRelays ?? MAX_RELAYS)) return false;
    this.relays.set(normalised, {
      url: normalised,
      status: 'idle',
      error: null,
      received: 0,
      attempts: 0,
      lastMessageAt: null,
      latencyMs: null,
    });
    for (const subscription of this.subscriptions.values()) {
      if (subscription.allRelays) subscription.relays.add(normalised);
    }
    this.emitState(normalised);
    return true;
  }

  removeRelay(url: string): void {
    const normalised = normaliseRelayUrl(url);
    if (!normalised) return;
    clearTimeout(this.reconnectTimers.get(normalised));
    this.reconnectTimers.delete(normalised);
    this.closeSocket(normalised);
    this.relays.delete(normalised);
    for (const subscription of this.subscriptions.values()) subscription.relays.delete(normalised);
    this.markDisconnected(normalised);
  }

  /** Подключение ко всем известным релеям. */
  connect(): void {
    if (this.closed) return;
    for (const url of this.relays.keys()) this.openSocket(url);
  }

  /** Добавляет релей и сразу подключается (кнопка «добавить релей»). */
  addAndConnect(url: string): boolean {
    const added = this.addRelay(url);
    if (!added) return false;
    const normalised = normaliseRelayUrl(url);
    if (normalised) this.openSocket(normalised);
    return true;
  }

  states(): RelayState[] {
    return Array.from(this.relays.values());
  }

  stateOf(url: string): RelayState | undefined {
    return this.relays.get(url);
  }

  get openCount(): number {
    let count = 0;
    for (const relay of this.relays.values()) if (relay.status === 'open') count += 1;
    return count;
  }

  onEvent(handler: RelayEvent): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  onState(handler: (state: RelayState) => void): () => void {
    this.stateHandlers.add(handler);
    return () => this.stateHandlers.delete(handler);
  }

  onEose(handler: (subId: string, relay: string) => void): () => void {
    this.eoseHandlers.add(handler);
    return () => this.eoseHandlers.delete(handler);
  }

  /**
   * Подписка на нескольких релеях сразу. События приходят в общий поток.
   */
  subscribe(filters: unknown[], relayUrls?: Iterable<string>, id = `sub-${Math.random().toString(36).slice(2, 10)}`): SubscriptionHandle {
    const relays = new Set<string>();
    for (const url of relayUrls ?? this.relays.keys()) {
      const normalised = normaliseRelayUrl(url);
      if (normalised && this.relays.has(normalised)) relays.add(normalised);
    }
    this.subscriptions.set(id, { filters, relays, allRelays: relayUrls === undefined });
    for (const url of relays) this.sendSubscribe(url, id, filters);
    return { id, close: () => this.unsubscribe(id) };
  }

  unsubscribe(id: string): void {
    const subscription = this.subscriptions.get(id);
    if (!subscription) return;
    for (const url of subscription.relays) this.sendJson(url, ['CLOSE', id]);
    this.subscriptions.delete(id);
  }

  /**
   * Публикация события. Ждёт подтверждений OK, пока не выйдет таймаут или не
   * ответят все подключённые релеи. resolved=ok, если хотя бы один релей принял.
   */
  publish(event: NostrEvent, timeoutMs = 6000): Promise<PublishReport> {
    const pending = this.pendingPublishes.get(event.id);
    if (pending) return pending.report;

    const results = new Map<string, PublishAck>();
    const awaiting = new Set<string>();
    const total = this.relays.size;

    for (const [url, state] of this.relays) {
      if (state.status !== 'open') {
        results.set(url, { relay: url, ok: false, message: 'no connection' });
        continue;
      }
      awaiting.add(url);
    }

    const report = (accepted: number): PublishReport => ({
        id: event.id,
        ok: accepted > 0,
        accepted,
        total,
        results: Array.from(results.values()),
    });
    if (awaiting.size === 0) return Promise.resolve(report(0));

    let resolveReport!: (value: PublishReport) => void;
    const promise = new Promise<PublishReport>((resolve) => { resolveReport = resolve; });
    const timer = setTimeout(() => this.finishPublish(event.id), timeoutMs);
    this.pendingPublishes.set(event.id, {
      awaiting, results, timer, report: promise,
      resolve: () => resolveReport(report(Array.from(results.values()).filter((result) => result.ok).length)),
    });
    for (const url of awaiting) this.sendJson(url, ['EVENT', event]);
    return promise;
  }

  private readonly pendingPublishes = new Map<string, PendingPublish>();

  /**
   * Завершает ожидание подтверждений: релеи, не ответившие вовремя, получают
   * явный статус «нет ответа», чтобы интерфейс не показывал ложный успех.
   */
  private finishPublish(eventId: string): void {
    const entry = this.pendingPublishes.get(eventId);
    if (!entry) return;
    this.pendingPublishes.delete(eventId);
    clearTimeout(entry.timer);
    for (const url of entry.awaiting) {
      if (!entry.results.has(url)) {
        entry.results.set(url, { relay: url, ok: false, message: 'no response' });
      }
    }
    entry.awaiting.clear();
    entry.resolve();
  }

  private markDisconnected(url: string): void {
    for (const [id, entry] of this.pendingPublishes) {
      if (!entry.awaiting.delete(url)) continue;
      entry.results.set(url, { relay: url, ok: false, message: 'connection closed' });
      if (entry.awaiting.size === 0) this.finishPublish(id);
    }
  }

  close(): void {
    this.closed = true;
    for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
    this.reconnectTimers.clear();
    for (const url of this.sockets.keys()) this.closeSocket(url);
    for (const eventId of Array.from(this.pendingPublishes.keys())) this.finishPublish(eventId);
  }

  private openSocket(url: string): void {
    if (this.closed) return;
    const state = this.relays.get(url);
    if (!state) return;
    if (this.sockets.has(url)) return;

    this.updateState(url, { status: 'connecting', error: null });
    let socket: WebSocket;
    try {
      socket = this.options.createSocket
        ? this.options.createSocket(url)
        : new WebSocket(url);
    } catch (error) {
      this.updateState(url, { status: 'error', error: `не удалось открыть: ${String(error)}` });
      this.scheduleReconnect(url);
      return;
    }

    this.sockets.set(url, socket);
    const timeout = setTimeout(() => {
      if (socket.readyState === 0) {
        this.updateState(url, { status: 'error', error: 'таймаут соединения' });
        try {
          socket.close();
        } catch {
          /* уже закрыт */
        }
      }
    }, SOCKET_TIMEOUT_MS);

    socket.onopen = () => {
      clearTimeout(timeout);
      this.updateState(url, { status: 'open', error: null, attempts: 0 });
      for (const [id, subscription] of this.subscriptions) {
        if (subscription.relays.has(url)) this.sendSubscribe(url, id, subscription.filters);
      }
    };

    socket.onmessage = (message: MessageEvent) => {
      this.handleMessage(url, message.data);
      const state = this.relays.get(url);
      if (state) state.lastMessageAt = Date.now();
    };

    socket.onerror = () => {
      clearTimeout(timeout);
      this.updateState(url, { status: 'error', error: 'ошибка соединения' });
    };

    socket.onclose = () => {
      clearTimeout(timeout);
      this.sockets.delete(url);
      this.markDisconnected(url);
      if (this.closed) return;
      this.updateState(url, { status: 'closed' });
      this.scheduleReconnect(url);
    };
  }

  private scheduleReconnect(url: string): void {
    if (this.closed || this.reconnectTimers.has(url)) return;
    const state = this.relays.get(url);
    const attempts = (state?.attempts ?? 0) + 1;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(attempts, 5)) * (0.75 + Math.random() * 0.5);
    this.updateState(url, { attempts });
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(url);
      this.openSocket(url);
    }, delay);
    this.reconnectTimers.set(url, timer);
  }

  private closeSocket(url: string): void {
    const socket = this.sockets.get(url);
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      socket.close();
    } catch {
      /* уже закрыт */
    }
    this.sockets.delete(url);
    const state = this.relays.get(url);
    if (state) state.status = 'closed';
  }

  private sendSubscribe(url: string, id: string, filters: unknown[]): void {
    this.sendJson(url, ['REQ', id, ...filters]);
  }

  private sendJson(url: string, payload: unknown): void {
    const socket = this.sockets.get(url);
    if (!socket || socket.readyState !== 1) return;
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      /* отправка в закрытый сокет — переподключение придёт само */
    }
  }

  private handleMessage(url: string, raw: unknown): void {
    if (typeof raw !== 'string') return;
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(data) || data.length === 0) return;
    const [type] = data;

    if (type === 'EVENT' && data.length >= 3) {
      if (typeof data[1] !== 'string' || !this.subscriptions.get(data[1])?.relays.has(url)) return;
      const event = data[2];
      if (!verifyEvent(event)) return;
      const state = this.relays.get(url);
      if (state) state.received += 1;
      for (const handler of this.eventHandlers) handler(event, url);
      return;
    }

    if (type === 'EOSE' && typeof data[1] === 'string') {
      for (const handler of this.eoseHandlers) handler(data[1], url);
      return;
    }

    if (type === 'OK' && typeof data[1] === 'string') {
      const ack: PublishAck = {
        relay: url,
        ok: data[2] === true,
        message: typeof data[3] === 'string' ? data[3] : '',
        params: typeof data[4] === 'string' ? data[4] : undefined,
      };
      const entry = this.pendingPublishes.get(data[1]);
      if (!entry?.awaiting.has(url)) return;
      this.updateState(url, { error: ack.ok ? null : explainAck(ack) });
      entry.results.set(url, ack);
      entry.awaiting.delete(url);
      if (entry.awaiting.size === 0) this.finishPublish(data[1]);
      return;
    }

    if (type === 'CLOSED' && typeof data[1] === 'string') {
      for (const [id, subscription] of this.subscriptions) {
        if (id === data[1]) subscription.relays.delete(url);
      }
      return;
    }

    if (type === 'NOTICE' && typeof data[1] === 'string') {
      this.updateState(url, { error: data[1] });
    }
  }

  private updateState(url: string, patch: Partial<RelayState>): void {
    const state = this.relays.get(url);
    if (!state) return;
    Object.assign(state, patch);
    this.emitState(url);
  }

  private emitState(url: string): void {
    const state = this.relays.get(url);
    if (!state) return;
    const snapshot = { ...state };
    this.options.onState?.(snapshot);
    for (const handler of this.stateHandlers) handler(snapshot);
  }
}

interface PendingPublish {
  report: Promise<PublishReport>;
  awaiting: Set<string>;
  results: Map<string, PublishAck>;
  resolve: () => void;
  timer: ReturnType<typeof setTimeout> | 0;
}

/** Понятное объяснение отказа релея. */
export function explainAck(ack: PublishAck): string {
  if (ack.ok) return 'принят';
  const [prefix, ...rest] = ack.message.split(':');
  const human = rest.join(':').trim();
  switch (prefix) {
    case 'pow':
      return `недостаточная работа: ${human || 'релей требует больше бит'}`;
    case 'rate-limited':
      return `ограничение частоты: ${human || 'попробуйте позже'}`;
    case 'blocked':
      return `заблокировано: ${human || 'ваш ключ не допущен'}`;
    case 'restricted':
      return `только для чтения: ${human || 'релей не принимает записи'}`;
    case 'duplicate':
      return 'уже есть на релее';
    case 'invalid':
      return `событие отклонено: ${human || 'неверный формат'}`;
    default:
      return ack.message || 'отказ без объяснения';
  }
}
