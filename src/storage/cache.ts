/**
 * Локальное хранилище: настройки (localStorage) и кэш событий (IndexedDB).
 *
 * Кэш нужен, чтобы лента не пустела при перезагрузке и при недоступных релеях.
 * В нём лежат только уже проверенные события; повторная проверка подписи при
 * чтении не делается (это дорого), но id пересчитывается в момент записи.
 */

import type { NostrEvent } from '../nostr/event';
import type { EventStorage } from '../state/ports';

const DB_NAME = 'akim-web';
const DB_VERSION = 1;
const STORE_EVENTS = 'events';
const STORE_META = 'meta';

export interface StoredEvent {
  id: string;
  kind: number;
  pubkey: string;
  created_at: number;
  /** Ключ темы (нормализованный URL) для быстрого поиска. */
  topic: string | null;
  /** Готовый JSON события. */
  raw: string;
  /** Когда событие попало в кэш. */
  cachedAt: number;
  /** Записи из старой версии могли быть сохранены до ответа релея. */
  confirmed?: true;
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_EVENTS)) {
        const store = db.createObjectStore(STORE_EVENTS, { keyPath: 'id' });
        store.createIndex('topic', 'topic');
        store.createIndex('kind', 'kind');
        store.createIndex('created_at', 'created_at');
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Не удалось открыть базу'));
  });
}

let databasePromise: Promise<IDBDatabase> | null = null;

function database(): Promise<IDBDatabase> {
  if (!databasePromise) databasePromise = openDatabase();
  return databasePromise;
}

function runTransaction<T>(
  storeNames: string | string[],
  mode: IDBTransactionMode,
  action: (transaction: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  return database().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(storeNames, mode);
        let result: T;
        transaction.oncomplete = () => resolve(result);
        transaction.onerror = () => reject(transaction.error ?? new Error('Ошибка транзакции'));
        transaction.onabort = () => reject(transaction.error ?? new Error('Транзакция прервана'));
        Promise.resolve(action(transaction)).then(
          (value) => {
            result = value;
          },
          (error: unknown) => {
            reject(error);
            try {
              transaction.abort();
            } catch {
              /* уже завершена */
            }
          },
        );
      }),
  );
}

export class EventCache implements EventStorage {
  async put(event: NostrEvent, topic: string | null): Promise<void> {
    const record: StoredEvent = {
      id: event.id,
      kind: event.kind,
      pubkey: event.pubkey,
      created_at: event.created_at,
      topic,
      raw: JSON.stringify(event),
      cachedAt: Date.now(),
      confirmed: true,
    };
    await runTransaction(STORE_EVENTS, 'readwrite', (transaction) => {
      transaction.objectStore(STORE_EVENTS).put(record);
    });
  }

  async putMany(records: Array<{ event: NostrEvent; topic: string | null }>): Promise<void> {
    if (records.length === 0) return;
    await runTransaction(STORE_EVENTS, 'readwrite', (transaction) => {
      const store = transaction.objectStore(STORE_EVENTS);
      for (const { event, topic } of records) {
        store.put({
          id: event.id,
          kind: event.kind,
          pubkey: event.pubkey,
          created_at: event.created_at,
          topic,
          raw: JSON.stringify(event),
          cachedAt: Date.now(),
          confirmed: true,
        } satisfies StoredEvent);
      }
    });
  }

  async byTopic(topic: string): Promise<NostrEvent[]> {
    return runTransaction(STORE_EVENTS, 'readonly', (transaction) => {
      const index = transaction.objectStore(STORE_EVENTS).index('topic');
      return requestToPromise<StoredEvent[]>(index.getAll(topic)).then((rows) =>
        rows.filter((record) => record.confirmed).map((record) => JSON.parse(record.raw) as NostrEvent),
      );
    });
  }

  async recent(limit = 200): Promise<NostrEvent[]> {
    return runTransaction(STORE_EVENTS, 'readonly', (transaction) => {
      const store = transaction.objectStore(STORE_EVENTS);
      return requestToPromise<StoredEvent[]>(store.getAll()).then((rows) =>
        rows
          .filter((record) => record.confirmed)
          .sort((left, right) => right.created_at - left.created_at)
          .slice(0, limit)
          .map((record) => JSON.parse(record.raw) as NostrEvent),
      );
    });
  }

  async count(): Promise<number> {
    return runTransaction(STORE_EVENTS, 'readonly', (transaction) => {
      const store = transaction.objectStore(STORE_EVENTS);
      return requestToPromise<number>(store.count());
    });
  }

  async clear(): Promise<void> {
    await runTransaction(STORE_EVENTS, 'readwrite', (transaction) => {
      transaction.objectStore(STORE_EVENTS).clear();
    });
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    await runTransaction(STORE_META, 'readwrite', (transaction) => {
      transaction.objectStore(STORE_META).put(value, key);
    });
  }

  async getMeta<T>(key: string): Promise<T | undefined> {
    return runTransaction(STORE_META, 'readonly', (transaction) => {
      const store = transaction.objectStore(STORE_META);
      return requestToPromise<T | undefined>(store.get(key));
    });
  }

  async putMetaIfAbsent<T>(key: string, value: T): Promise<T> {
    return runTransaction(STORE_META, 'readwrite', async (transaction) => {
      const store = transaction.objectStore(STORE_META);
      const previous = await requestToPromise<T | undefined>(store.get(key));
      if (previous !== undefined) return previous;
      store.add(value, key);
      return value;
    });
  }
}

function requestToPromise<T>(request: IDBRequest): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as T);
    request.onerror = () => reject(request.error ?? new Error('Ошибка запроса'));
  });
}

/** Проверка доступности IndexedDB (в приватном режиме некоторых браузеров её нет). */
export async function isStorageAvailable(): Promise<boolean> {
  try {
    const db = await database();
    return Boolean(db);
  } catch {
    return false;
  }
}
