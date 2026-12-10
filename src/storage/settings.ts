import { distinctRelays } from '../lib/relay-url';
import { normaliseTopicUrl } from '../lib/topic';
import type { OpenedTopic, Settings } from '../state/store';

const SETTINGS_KEY = 'akim-web.settings';
const LEGACY_DEFAULT_RELAYS = [
  'wss://relay.damus.io', 'wss://relay.primal.net', 'wss://nos.lol', 'wss://offchain.pub', 'wss://nostr.mom',
];

function readOpenedTopics(input: unknown): OpenedTopic[] {
  if (!Array.isArray(input)) return [];
  const topics = new Map<string, OpenedTopic>();
  for (const entry of input) {
    if (typeof entry?.url !== 'string') continue;
    const topic = normaliseTopicUrl(entry.url);
    if (!topic || topics.has(topic.id)) continue;
    const title = typeof entry.title === 'string' ? entry.title.trim().slice(0, 100) : '';
    topics.set(topic.id, { url: topic.id, title });
  }
  return [...topics.values()];
}

export function loadSettings(): Settings {
  const defaults: Settings = { relays: [], sort: 'trust', openedTopics: [] };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<Settings> & { manualRelaySelection?: boolean };
    const relays = Array.isArray(parsed.relays)
      ? distinctRelays(parsed.relays.filter((url): url is string => typeof url === 'string'))
      : [];
    // В старой версии полный набор добавлялся автоматически. Свои адреса и изменённые наборы сохраняются.
    const oldPreset = parsed.manualRelaySelection !== true
      && LEGACY_DEFAULT_RELAYS.every((url) => relays.includes(url));
    return {
      relays: oldPreset ? relays.filter((url) => !LEGACY_DEFAULT_RELAYS.includes(url)) : relays,
      sort: parsed.sort === 'newest' || parsed.sort === 'oldest' || parsed.sort === 'work' ? parsed.sort : 'trust',
      openedTopics: readOpenedTopics(parsed.openedTopics),
    };
  } catch {
    return defaults;
  }
}

export function saveSettings(settings: Settings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...settings, manualRelaySelection: true }));
  } catch {
    /* Настройки живут до перезагрузки, если браузер запретил запись. */
  }
}
