import { encodeNpub } from '../nostr/keys';
import type { CounterpartySource } from '../trust/counterparties';

const REGISTRY = 'https://vcards.cybercore-hub.ru/api/registry/{did}';

export function agentBindingMarker(author: string): string {
  return `vetka-nostr:${encodeNpub(author)}`;
}

async function getJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    credentials: 'omit',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(6000),
  });
  return response.ok ? response.json() : null;
}

function urlForDid(template: string, did: string): string {
  const url = new URL(template.replaceAll('{did}', encodeURIComponent(did)), location.origin);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Ожидался адрес HTTP(S)');
  if (!template.includes('{did}')) url.searchParams.set('did', did);
  return url.href;
}

/** Формат будущего источника локализован в этом адаптере. */
export function createCounterpartySource(
  endpoint: string | undefined, registry = REGISTRY,
): CounterpartySource | undefined {
  const template = endpoint?.trim();
  if (!template) return undefined;
  return {
    async count(did, author) {
      try {
        const result = await getJson(urlForDid(template, did)) as {
          count?: unknown;
          verifiedNostrPubkey?: unknown;
        } | null;
        const count = result?.count;
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null;
        // Источник может подтвердить привязку сам, чтобы браузеру не пришлось обращаться к визитнице.
        if (result?.verifiedNostrPubkey !== undefined) return result.verifiedNostrPubkey === author ? count : null;
        const card = await getJson(urlForDid(registry, did)) as {
          did?: unknown;
          humanLayer?: { description?: unknown };
        } | null;
        const description = card?.humanLayer?.description;
        // Заявка в Nostr подписана автором, а строка на его визитке подтверждает привязку со стороны агента.
        if (card?.did !== did || typeof description !== 'string'
          || !description.split(/\r?\n/).some((line) => line.trim() === agentBindingMarker(author))) return null;
        return count;
      } catch {
        return null;
      }
    },
  };
}
