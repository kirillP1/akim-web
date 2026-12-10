import { generateSecretKey, isValidSecretKey } from '../nostr/keys';
import type { EventCache } from './cache';

interface KeyRecord {
  key: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
}

export class CyberCoreKeyConflict extends Error {}

/** Хранилище ключей Nostr для входа через Hub в этом браузере. */
export async function cyberCoreSigningKey(
  storage: Pick<EventCache, 'getMeta' | 'putMetaIfAbsent'>,
  issuer: string,
  did: string,
  existingSecret?: string,
): Promise<string> {
  const id = `cybercore-key:${issuer}\n${did}`;
  const additionalData = new TextEncoder().encode(id);
  let record = await storage.getMeta<KeyRecord>(id);
  if (!record) {
    const secret = existingSecret ?? generateSecretKey();
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, new TextEncoder().encode(secret));
    record = await storage.putMetaIfAbsent(id, { key, iv, data });
  }
  const buffer = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: record.iv, additionalData }, record.key, record.data,
  );
  const secret = new TextDecoder().decode(buffer);
  if (!isValidSecretKey(secret)) throw new Error('Локальный ключ Nostr повреждён');
  if (existingSecret && secret !== existingSecret) {
    throw new CyberCoreKeyConflict('Этот DID уже связан с другим ключом Nostr в этом браузере');
  }
  return secret;
}
