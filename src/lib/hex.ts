/**
 * Кодирование байтов и строк. Тонкая обёртка, чтобы весь код приложения
 * пользовался одними и теми же функциями (и одними и теми же проверками).
 */

import { bytesToHex as nobleBytesToHex, hexToBytes as nobleHexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';

export { utf8ToBytes };

export function bytesToHex(bytes: Uint8Array): string {
  return nobleBytesToHex(bytes);
}

export function hexToBytes(hex: string): Uint8Array {
  return nobleHexToBytes(hex);
}

export const HEX_32_BYTES = /^[0-9a-f]{64}$/;
export const HEX_64_BYTES = /^[0-9a-f]{128}$/;

/** 32-байтовое значение в hex: ключ, id события, x-only публичный ключ. */
export function isHex32(value: unknown): value is string {
  return typeof value === 'string' && HEX_32_BYTES.test(value);
}

/** 64-байтовое значение в hex: подпись Schnorr. */
export function isHex64(value: unknown): value is string {
  return typeof value === 'string' && HEX_64_BYTES.test(value);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(value: string): Uint8Array {
  const normalised = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalised + '='.repeat((4 - (normalised.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** Короткий вид ключа: 8 символов в начале и в конце. */
export function shortKey(key: string, head = 8, tail = 6): string {
  if (key.length <= head + tail + 1) return key;
  return `${key.slice(0, head)}…${key.slice(-tail)}`;
}

/**
 * Строка должна быть корректным UTF-16 без одиночных суррогатов: такие строки
 * нельзя закодировать в UTF-8 однозначно, поэтому id события с ними не воспроизводим.
 */
export function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}
