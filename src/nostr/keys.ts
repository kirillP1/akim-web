/**
 * Ключи Nostr: генерация, разбор пользовательского ввода, NIP-19 (nsec/npub),
 * шифрование секретного ключа паролем для хранения в браузере.
 *
 * Вход в систему — по ключу: либо вставляете существующий nsec (или 64 hex),
 * либо создаёте новый. Восстановление доступа выполняется тем же ключом, никаких
 * серверов и паролей на стороне релиза.
 */

import { secp256k1, schnorr } from '@noble/curves/secp256k1.js';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bech32 } from '@scure/base';
import { bytesToBase64Url, base64UrlToBytes, bytesToHex, hexToBytes, isHex32 } from '../lib/hex';

export interface KeyPair {
  secretKey: string;
  publicKey: string;
  nsec: string;
  npub: string;
}

const DEFAULT_SCRYPT = { N: 2 ** 15, r: 8, p: 1, dkLen: 32 } as const;

export function generateSecretKey(): string {
  return bytesToHex(secp256k1.utils.randomSecretKey());
}

export function publicKeyFromSecret(secretKey: string): string {
  const full = secp256k1.getPublicKey(hexToBytes(secretKey), true);
  return bytesToHex(full.slice(1));
}

export function keyPairFromSecret(secretKey: string): KeyPair {
  const publicKey = publicKeyFromSecret(secretKey);
  return {
    secretKey,
    publicKey,
    nsec: encodeNsec(secretKey),
    npub: encodeNpub(publicKey),
  };
}

export function createKeyPair(): KeyPair {
  return keyPairFromSecret(generateSecretKey());
}

export function encodeNsec(secretKey: string): string {
  return bech32.encode('nsec', bech32.toWords(hexToBytes(secretKey)), 1023);
}

export function encodeNpub(publicKey: string): string {
  return bech32.encode('npub', bech32.toWords(hexToBytes(publicKey)), 1023);
}

export function decodeNsec(value: string): string | null {
  try {
    const { prefix, words } = bech32.decode(value.trim() as `${string}1${string}`, 1023);
    if (prefix !== 'nsec') return null;
    const bytes = bech32.fromWords(words);
    if (bytes.length !== 32) return null;
    const secretKey = bytesToHex(bytes);
    return isValidSecretKey(secretKey) ? secretKey : null;
  } catch {
    return null;
  }
}

export function decodeNpub(value: string): string | null {
  try {
    const { prefix, words } = bech32.decode(value.trim() as `${string}1${string}`, 1023);
    if (prefix !== 'npub') return null;
    const bytes = bech32.fromWords(words);
    return bytes.length === 32 ? bytesToHex(bytes) : null;
  } catch {
    return null;
  }
}

export function isValidSecretKey(value: string): boolean {
  if (!isHex32(value)) return false;
  try {
    return secp256k1.utils.isValidSecretKey(hexToBytes(value));
  } catch {
    return false;
  }
}

export type ParsedKey =
  | { kind: 'secret'; secretKey: string }
  | { kind: 'public'; publicKey: string };

/**
 * Разбирает ключ для входа. 64 hex-символа неоднозначны (секретный скаляр или
 * x-only публичный ключ), поэтому необязательный аргумент `expect` снимает
 * неоднозначность там, где вызывающий код её знает.
 */
export function parseKeyInput(raw: string, expect?: 'secret' | 'public'): ParsedKey | null {
  const value = raw.trim();
  if (!value) return null;
  if (/^nsec1/i.test(value)) {
    const secretKey = decodeNsec(value);
    return secretKey ? { kind: 'secret', secretKey } : null;
  }
  if (/^npub1/i.test(value)) {
    const publicKey = decodeNpub(value);
    return publicKey ? { kind: 'public', publicKey } : null;
  }
  if (!isHex32(value)) return null;
  const hex = value.toLowerCase();
  if (expect === 'secret') return isValidSecretKey(hex) ? { kind: 'secret', secretKey: hex } : null;
  if (expect === 'public') return isXOnlyPoint(hex) ? { kind: 'public', publicKey: hex } : null;
  if (isValidSecretKey(hex)) return { kind: 'secret', secretKey: hex };
  if (isXOnlyPoint(hex)) return { kind: 'public', publicKey: hex };
  return null;
}

export function isXOnlyPoint(publicKey: string): boolean {
  try {
    secp256k1.Point.fromHex(`02${publicKey}`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Проверка ключа «на месте»: подписываем пробное сообщение и сверяем подпись.
 * Так мы не полагаемся только на форму ключа.
 */
export function selfTestKey(secretKey: string): boolean {
  try {
    const message = sha256(new TextEncoder().encode('akim-web key self test'));
    const signature = schnorr.sign(message, hexToBytes(secretKey));
    return schnorr.verify(signature, message, hexToBytes(publicKeyFromSecret(secretKey)));
  } catch {
    return false;
  }
}

export interface EncryptedSecret {
  version: 1;
  kdf: 'scrypt';
  N: number;
  r: number;
  p: number;
  salt: string;
  iv: string;
  data: string;
  npub: string;
  createdAt: number;
}

/**
 * Шифрует секретный ключ паролем: scrypt (N=2^15) → 32 байта → AES-GCM.
 * Параметры KDF записываются в контейнер, чтобы их можно было поднять в будущем.
 */
export async function encryptSecret(
  secretKey: string,
  password: string,
  salt: Uint8Array = crypto.getRandomValues(new Uint8Array(16)),
): Promise<EncryptedSecret> {
  const keyBytes = await scryptAsync(password.normalize('NFKC'), salt, DEFAULT_SCRYPT);
  const aesKey = await crypto.subtle.importKey('raw', keyBytes as BufferSource, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: new TextEncoder().encode('akim-web-v1') },
    aesKey,
    hexToBytes(secretKey) as BufferSource,
  );
  return {
    version: 1,
    kdf: 'scrypt',
    N: DEFAULT_SCRYPT.N,
    r: DEFAULT_SCRYPT.r,
    p: DEFAULT_SCRYPT.p,
    salt: bytesToBase64Url(salt),
    iv: bytesToBase64Url(iv),
    data: bytesToBase64Url(new Uint8Array(ciphertext)),
    npub: encodeNpub(publicKeyFromSecret(secretKey)),
    createdAt: Date.now(),
  };
}

/** Расшифровывает контейнер; null означает неверный пароль или повреждённые данные. */
export async function decryptSecret(container: EncryptedSecret, password: string): Promise<string | null> {
  try {
    if (container.version !== 1 || container.kdf !== 'scrypt') return null;
    const salt = base64UrlToBytes(container.salt);
    const keyBytes = await scryptAsync(password.normalize('NFKC'), salt, {
      N: container.N,
      r: container.r,
      p: container.p,
      dkLen: 32,
    });
    const aesKey = await crypto.subtle.importKey('raw', keyBytes as BufferSource, 'AES-GCM', false, ['decrypt']);
    const plaintext = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: base64UrlToBytes(container.iv) as BufferSource,
        additionalData: new TextEncoder().encode('akim-web-v1'),
      },
      aesKey,
      base64UrlToBytes(container.data) as BufferSource,
    );
    const secretKey = bytesToHex(new Uint8Array(plaintext));
    return isValidSecretKey(secretKey) ? secretKey : null;
  } catch {
    return null;
  }
}
