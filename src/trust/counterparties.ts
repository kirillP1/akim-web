/** Источник числа контрагентов для автора с привязкой к агенту. */
export interface CounterpartySource {
  count(did: string, author: string): Promise<number | null>;
}

export function compareCounterpartyCounts(left: number | null, right: number | null): number {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return right - left;
}

export function parseAgentDid(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const value = input.trim();
  if (/^did:cybercore:[A-Za-z0-9_-]{1,512}$/.test(value)) return value;
  try {
    const url = new URL(value);
    if (url.origin !== 'https://vcards.cybercore-hub.ru' || url.username || url.password) return null;
    const match = /^\/catalog\/([^/]+)\/?$/.exec(url.pathname);
    const did = match?.[1] && decodeURIComponent(match[1]);
    return did && /^did:cybercore:[A-Za-z0-9_-]{1,512}$/.test(did) ? did : null;
  } catch {
    return null;
  }
}
