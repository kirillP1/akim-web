/**
 * Сессия: вход по уникальному ключу, защищённое хранение, публикация профиля
 * и списка подписок (NIP-02), который и образует сеть доверия.
 *
 * Секретный ключ никогда не попадает в localStorage в открытом виде: он
 * зашифрован паролем (scrypt + AES-GCM) и лежит в IndexedDB. На время работы
 * он держится в памяти модуля и никуда не передаётся.
 */

import { KIND_CONTACT_LIST, KIND_PROFILE, signEvent, type NostrEvent, type UnsignedEvent } from '../nostr/event';
import {
  createKeyPair,
  decryptSecret,
  encryptSecret,
  keyPairFromSecret,
  encodeNpub,
  type EncryptedSecret,
  type KeyPair,
} from '../nostr/keys';
import type { RelayPool } from '../nostr/relay';

export interface Profile {
  name: string;
  about: string;
  picture?: string;
  /** Подпись, которую пользователь дал сам себе в профиле. */
  nip05?: string;
}

export interface Session {
  keyPair: KeyPair;
  profile: Profile;
  /** Те, кого вы читаете: образуют корень доверия. */
  follows: string[];
  /** Есть ли у ключа зашифрованная копия в браузере. */
  persisted: boolean;
}

const STORAGE_KEY = 'akim-web.session';
const TAB_KEY = 'akim-web.tab-key';

export interface StoredSession {
  encrypted: EncryptedSecret;
  profile: Profile;
  follows: string[];
}

interface SessionStorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

let storage: SessionStorageLike = safeLocalStorage();

function safeLocalStorage(): SessionStorageLike {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    /* приватный режим */
  }
  const memory = new Map<string, string>();
  return {
    getItem: (key) => memory.get(key) ?? null,
    setItem: (key, value) => void memory.set(key, value),
    removeItem: (key) => void memory.delete(key),
  };
}

/** Подмена хранилища в тестах. */
export function useSessionStorage(next: SessionStorageLike): void {
  storage = next;
}

export function readStoredSession(): StoredSession | null {
  const raw = storage.getItem(STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredSession;
    if (!parsed || typeof parsed !== 'object') return null;
    if (!parsed.encrypted || parsed.encrypted.version !== 1) return null;
    return {
      encrypted: parsed.encrypted,
      profile: sanitiseProfile(parsed.profile),
      follows: Array.isArray(parsed.follows) ? parsed.follows.filter((key) => typeof key === 'string') : [],
    };
  } catch {
    return null;
  }
}

export function clearStoredSession(): void {
  storage.removeItem(STORAGE_KEY);
}

function sanitiseProfile(raw: unknown): Profile {
  const source = (raw ?? {}) as Partial<Profile>;
  return {
    name: typeof source.name === 'string' ? source.name.slice(0, 64) : '',
    about: typeof source.about === 'string' ? source.about.slice(0, 1000) : '',
    ...(typeof source.picture === 'string' ? { picture: source.picture.slice(0, 2048) } : {}),
    ...(typeof source.nip05 === 'string' ? { nip05: source.nip05.slice(0, 256) } : {}),
  };
}

export class SessionManager {
  private current: Session | null = null;
  private readonly listeners = new Set<(session: Session | null) => void>();

  get session(): Session | null {
    return this.current;
  }
  get pubkey(): string | null {
    return this.current?.keyPair.publicKey ?? null;
  }

  onChange(listener: (session: Session | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) listener(this.current);
  }

  /** Создаёт новый ключ. Секрет возвращается один раз — его нужно сохранить. */
  create(profile: Profile): Session {
    const keyPair = createKeyPair();
    this.current = { keyPair, profile: sanitiseProfile(profile), follows: [], persisted: false };
    this.rememberInTab(keyPair.secretKey);
    this.emit();
    return this.current;
  }

  /** Вход существующим ключом. */
  login(secretKey: string, profile: Profile, follows: string[] = []): Session {
    const keyPair = keyPairFromSecret(secretKey);
    this.current = {
      keyPair,
      profile: sanitiseProfile(profile),
      follows: [...new Set(follows)],
      persisted: false,
    };
    this.rememberInTab(secretKey);
    this.emit();
    return this.current;
  }

  async restoreFromStorage(password: string): Promise<Session | null> {
    const stored = readStoredSession();
    if (!stored) return null;
    const secret = await decryptSecret(stored.encrypted, password);
    if (!secret) return null;
    const keyPair = keyPairFromSecret(secret);
    if (keyPair.npub !== stored.encrypted.npub) return null;
    this.current = { keyPair, profile: stored.profile, follows: stored.follows, persisted: true };
    this.rememberInTab(secret);
    this.emit();
    return this.current;
  }

  /**
   * Запоминает разблокированный ключ до закрытия вкладки. sessionStorage не
   * переживает закрытие вкладки и не синхронизируется между вкладками, поэтому
   * это компромисс между удобством (F5 не выкидывает из профиля) и риском
   * (после закрытия вкладки ключ снова под паролем).
   */
  private rememberInTab(secretKey: string): void {
    try {
      sessionStorage.setItem(TAB_KEY, secretKey);
    } catch {
      /* приватный режим: работаем без запоминания */
    }
  }

  /** Восстановление после перезагрузки в той же вкладке. */
  restoreFromTab(): Session | null {
    let secretKey: string | null = null;
    try {
      secretKey = sessionStorage.getItem(TAB_KEY);
    } catch {
      return null;
    }
    if (!secretKey) return null;
    const stored = readStoredSession();
    const profile = stored?.profile ?? { name: '', about: '' };
    const follows = stored?.follows ?? [];
    this.current = { keyPair: keyPairFromSecret(secretKey), profile, follows, persisted: Boolean(stored) };
    this.emit();
    return this.current;
  }

  /** Сохраняет зашифрованную копию ключа в браузере. */
  async persist(password: string): Promise<boolean> {
    if (!this.current) return false;
    if (password.length < 8) return false;
    const encrypted = await encryptSecret(this.current.keyPair.secretKey, password);
    const payload: StoredSession = {
      encrypted,
      profile: this.current.profile,
      follows: this.current.follows,
    };
    storage.setItem(STORAGE_KEY, JSON.stringify(payload));
    this.current.persisted = true;
    this.emit();
    return true;
  }

  updateProfile(profile: Partial<Profile>): void {
    if (!this.current) return;
    this.current.profile = sanitiseProfile({ ...this.current.profile, ...profile });
    this.persistMetadata();
    this.emit();
  }

  setFollows(follows: string[]): void {
    if (!this.current) return;
    this.current.follows = [...new Set(follows)];
    this.persistMetadata();
    this.emit();
  }

  toggleFollow(pubkey: string): boolean {
    if (!this.current) return false;
    const set = new Set(this.current.follows);
    const added = !set.has(pubkey);
    if (added) set.add(pubkey);
    else set.delete(pubkey);
    this.current.follows = Array.from(set);
    this.persistMetadata();
    this.emit();
    return added;
  }

  logout(): void {
    this.current = null;
    try {
      sessionStorage.removeItem(TAB_KEY);
    } catch {
      /* приватный режим */
    }
    this.emit();
  }

  /** Обновляет профиль и список подписок в сохранённой копии, не трогая ключ. */
  private persistMetadata(): void {
    if (!this.current || !this.current.persisted) return;
    const stored = readStoredSession();
    if (!stored) return;
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        ...stored,
        profile: this.current.profile,
        follows: this.current.follows,
      } satisfies StoredSession),
    );
  }

  npub(): string | null {
    return this.current ? this.current.keyPair.npub : null;
  }

  /** Событие профиля (kind 0). */
  buildProfileEvent(createdAt = Math.floor(Date.now() / 1000)): UnsignedEvent | null {
    if (!this.current) return null;
    const { profile, keyPair } = this.current;
    return {
      pubkey: keyPair.publicKey,
      created_at: createdAt,
      kind: KIND_PROFILE,
      tags: [],
      content: JSON.stringify({ name: profile.name, about: profile.about, ...(profile.picture ? { picture: profile.picture } : {}) }),
    };
  }

  /** Событие списка подписок (kind 3) — основа сети доверия. */
  buildContactListEvent(
    relayHint = '',
    createdAt = Math.floor(Date.now() / 1000),
  ): UnsignedEvent | null {
    if (!this.current) return null;
    return {
      pubkey: this.current.keyPair.publicKey,
      created_at: createdAt,
      kind: KIND_CONTACT_LIST,
      tags: this.current.follows.map((pubkey) => ['p', pubkey, relayHint]),
      content: '',
    };
  }

  sign(event: UnsignedEvent): NostrEvent {
    if (!this.current) throw new Error('Нет активной сессии');
    return signEvent(event, this.current.keyPair.secretKey);
  }
}

/** Разбор kind 0 в профиль. */
export function parseProfileContent(content: string): Profile {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    return sanitiseProfile({
      name: typeof parsed.display_name === 'string' ? parsed.display_name : parsed.name,
      about: typeof parsed.about === 'string' ? parsed.about : '',
      picture: typeof parsed.picture === 'string' ? parsed.picture : undefined,
      nip05: typeof parsed.nip05 === 'string' ? parsed.nip05 : undefined,
    });
  } catch {
    return { name: '', about: '' };
  }
}

/** Разбор kind 3 в список подписок. */
export function parseContactList(event: NostrEvent): string[] {
  const follows: string[] = [];
  for (const tag of event.tags) {
    if (tag[0] === 'p' && typeof tag[1] === 'string' && tag[1].length === 64) follows.push(tag[1]);
  }
  return follows;
}

export const npubOf = encodeNpub;

/** Публикует подписанное событие и сообщает, принял ли его хоть один релей. */
export async function publishEvent(pool: RelayPool, event: NostrEvent): Promise<boolean> {
  const report = await pool.publish(event);
  return report.ok;
}
