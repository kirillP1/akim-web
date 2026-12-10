/**
 * Сессия: вход по уникальному ключу, защищённое хранение, публикация профиля
 * и списка подписок (NIP-02), который и образует сеть доверия.
 *
 * Секретный ключ никогда не попадает в localStorage в открытом виде: он
 * зашифрован паролем (scrypt + AES-GCM) и лежит в IndexedDB. На время работы
 * он держится в памяти модуля и никуда не передаётся.
 */

import { KIND_PROFILE, signEvent, type NostrEvent, type UnsignedEvent } from '../nostr/event';
import {
  createKeyPair,
  decryptSecret,
  encryptSecret,
  keyPairFromSecret,
  encodeNpub,
  type EncryptedSecret,
  type KeyPair,
} from '../nostr/keys';
import { parseAgentDid } from '../trust/counterparties';

export interface Profile {
  name: string;
  about: string;
  picture?: string;
  /** Подпись, которую пользователь дал сам себе в профиле. */
  nip05?: string;
  agentDid?: string;
}

export interface Session {
  keyPair: KeyPair;
  profile: Profile;
  /** Есть ли у ключа зашифрованная копия в браузере. */
  persisted: boolean;
  cyberCoreDid?: string;
}

const STORAGE_KEY = 'akim-web.session';
const TAB_KEY = 'akim-web.tab-key';
const TAB_PROFILE = 'akim-web.tab-profile';

export interface StoredSession {
  encrypted: EncryptedSecret;
  profile: Profile;
  /** Сохраняем поле старых резервных копий при обновлении профиля. */
  follows?: string[];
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
  const agentDid = parseAgentDid(source.agentDid);
  return {
    name: typeof source.name === 'string' ? source.name.slice(0, 64) : '',
    about: typeof source.about === 'string' ? source.about.slice(0, 1000) : '',
    ...(typeof source.picture === 'string' ? { picture: source.picture.slice(0, 2048) } : {}),
    ...(typeof source.nip05 === 'string' ? { nip05: source.nip05.slice(0, 256) } : {}),
    ...(agentDid ? { agentDid } : {}),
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
    this.current = { keyPair, profile: sanitiseProfile(profile), persisted: false };
    this.rememberInTab(keyPair.secretKey);
    this.emit();
    return this.current;
  }

  /** Вход существующим ключом. */
  login(secretKey: string, profile: Profile, cyberCoreDid?: string): Session {
    const keyPair = keyPairFromSecret(secretKey);
    this.current = {
      keyPair,
      profile: sanitiseProfile(profile),
      persisted: false,
      cyberCoreDid,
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
    this.current = { keyPair, profile: stored.profile, persisted: true };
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
      if (this.current) {
        const { keyPair, profile, cyberCoreDid } = this.current;
        sessionStorage.setItem(TAB_PROFILE, JSON.stringify({ pubkey: keyPair.publicKey, profile, cyberCoreDid }));
      }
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
    const keyPair = keyPairFromSecret(secretKey);
    const stored = readStoredSession();
    const sameKey = stored?.encrypted.npub === keyPair.npub;
    let profile = stored && sameKey ? stored.profile : { name: '', about: '' };
    let cyberCoreDid: string | undefined;
    try {
      const tab = JSON.parse(sessionStorage.getItem(TAB_PROFILE) ?? 'null') as {
        pubkey?: string;
        profile?: unknown;
        cyberCoreDid?: unknown;
      } | null;
      if (tab?.pubkey === keyPair.publicKey) {
        profile = sanitiseProfile(tab.profile);
        cyberCoreDid = parseAgentDid(tab.cyberCoreDid) ?? undefined;
      }
    } catch {
      /* Повреждённые метаданные вкладки можно восстановить с релея. */
    }
    this.current = { keyPair, profile, persisted: sameKey, cyberCoreDid };
    this.emit();
    return this.current;
  }

  /** Сохраняет зашифрованную копию ключа в браузере. */
  async persist(password: string): Promise<boolean> {
    const current = this.current;
    if (!current) return false;
    if (password.length < 8) return false;
    const encrypted = await encryptSecret(current.keyPair.secretKey, password);
    if (this.current !== current) return false;
    const previous = readStoredSession();
    const payload: StoredSession = {
      encrypted,
      profile: current.profile,
      follows: previous?.encrypted.npub === encrypted.npub ? previous.follows : undefined,
    };
    storage.setItem(STORAGE_KEY, JSON.stringify(payload));
    current.persisted = true;
    this.emit();
    return true;
  }

  updateProfile(profile: Partial<Profile>): void {
    if (!this.current) return;
    this.current.profile = sanitiseProfile({ ...this.current.profile, ...profile });
    this.rememberInTab(this.current.keyPair.secretKey);
    this.persistMetadata();
    this.emit();
  }

  logout(): void {
    this.current = null;
    try {
      sessionStorage.removeItem(TAB_KEY);
      sessionStorage.removeItem(TAB_PROFILE);
    } catch {
      /* приватный режим */
    }
    this.emit();
  }

  /** Обновляет метаданные сохранённой копии того же ключа. */
  private persistMetadata(): void {
    if (!this.current || !this.current.persisted) return;
    const stored = readStoredSession();
    if (stored?.encrypted.npub !== this.current.keyPair.npub) return;
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify({
        ...stored, profile: this.current.profile,
      } satisfies StoredSession));
    } catch {
      /* Опубликованный профиль можно восстановить с релея. */
    }
  }

  npub(): string | null {
    return this.current ? this.current.keyPair.npub : null;
  }

  /** Событие профиля (kind 0). */
  buildProfileEvent(
    createdAt = Math.floor(Date.now() / 1000),
    profile = this.current?.profile,
    previousContent?: string,
  ): UnsignedEvent | null {
    if (!this.current || !profile) return null;
    const { keyPair } = this.current;
    const metadata = { ...readProfileMetadata(previousContent), name: profile.name, about: profile.about };
    if ('display_name' in metadata) metadata.display_name = profile.name;
    if (profile.picture) Object.assign(metadata, { picture: profile.picture });
    if (profile.nip05) Object.assign(metadata, { nip05: profile.nip05 });
    Object.assign(metadata, { cybercore_did: profile.agentDid });
    return {
      pubkey: keyPair.publicKey,
      created_at: createdAt,
      kind: KIND_PROFILE,
      tags: [],
      content: JSON.stringify(metadata),
    };
  }

  sign(event: UnsignedEvent): NostrEvent {
    if (!this.current) throw new Error('Нет активной сессии');
    return signEvent(event, this.current.keyPair.secretKey);
  }
}

function readProfileMetadata(content: string | undefined): Record<string, unknown> {
  try {
    const metadata: unknown = JSON.parse(content ?? '{}');
    return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      ? metadata as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** Разбор kind 0 в профиль. */
export function parseProfileContent(content: string): Profile {
  const parsed = readProfileMetadata(content);
  return sanitiseProfile({
    name: typeof parsed.display_name === 'string' ? parsed.display_name : parsed.name,
    about: parsed.about,
    picture: parsed.picture,
    nip05: parsed.nip05,
    agentDid: parsed.cybercore_did,
  });
}

export const npubOf = encodeNpub;
