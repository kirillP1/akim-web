import type { NostrEvent } from '../nostr/event';

export interface RelayState {
  url: string;
  status: 'idle' | 'connecting' | 'open' | 'closed' | 'error';
  error: string | null;
  received: number;
  attempts: number;
  lastMessageAt: number | null;
  latencyMs: number | null;
}

export interface SubscriptionHandle {
  id: string;
  close: () => void;
}

export interface PublishAck {
  relay: string;
  ok: boolean;
  message: string;
  params?: string;
}

export interface PublishReport {
  id: string;
  ok: boolean;
  accepted: number;
  total: number;
  results: PublishAck[];
}

export interface EventTransport {
  connect(): void;
  addAndConnect(url: string): boolean;
  removeRelay(url: string): void;
  states(): RelayState[];
  onState(handler: (state: RelayState) => void): () => void;
  onEvent(handler: (event: NostrEvent, relay: string) => void): () => void;
  subscribe(filters: unknown[], relayUrls?: Iterable<string>, id?: string): SubscriptionHandle;
  publish(event: NostrEvent): Promise<PublishReport>;
  close(): void;
}

export interface EventStorage {
  put(event: NostrEvent, topic: string): Promise<void>;
  recent(limit?: number): Promise<NostrEvent[]>;
  byTopic(topic: string): Promise<NostrEvent[]>;
  count(): Promise<number>;
  setMeta(key: string, value: NostrEvent): Promise<void>;
  getMeta<T>(key: string): Promise<T | undefined>;
}
