// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { PUBLIC_RELAYS } from '../../src/nostr/relay-directory';
import { loadSettings, saveSettings } from '../../src/storage/settings';

const KEY = 'akim-web.settings';

beforeEach(() => localStorage.removeItem(KEY));

describe('выбранные релеи и история обсуждений', () => {
  it('начинает без релеев и обсуждений', () => {
    expect(loadSettings()).toEqual({ relays: [], sort: 'trust', openedTopics: [] });
  });

  it('снимает старый автоматический набор, сохраняя добавленный адрес', () => {
    localStorage.setItem(KEY, JSON.stringify({
      sort: 'newest',
      relays: [...PUBLIC_RELAYS.map(({ url }) => url), 'wss://my-relay.example'],
    }));
    expect(loadSettings()).toEqual({ sort: 'newest', relays: ['wss://my-relay.example'], openedTopics: [] });
  });

  it('сохраняет выбранный вручную набор и нормализует дубли в истории', () => {
    const relays = PUBLIC_RELAYS.map(({ url }) => url);
    saveSettings({
      relays, sort: 'trust',
      openedTopics: [
        { url: 'https://example.com/topic/#note', title: 'Моя тема' },
        { url: 'https://example.com/topic', title: 'Дубликат' },
      ],
    });
    expect(loadSettings()).toEqual({
      relays, sort: 'trust', openedTopics: [{ url: 'https://example.com/topic', title: 'Моя тема' }],
    });
  });
});
