export const MAX_RELAYS = 24;

export function normaliseRelayUrl(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  try {
    const url = new URL(text.includes('://') ? text : `wss://${text}`);
    if (url.protocol !== 'wss:' && url.protocol !== 'ws:') return null;
    if (url.username || url.password) return null;
    url.hash = '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

export function distinctRelays(urls: string[]): string[] {
  return [...new Set(urls.map(normaliseRelayUrl).filter((url): url is string => url !== null))]
    .slice(0, MAX_RELAYS);
}
