/** Адреса публичных релеев для каталога. Подключение включается пользователем. */
export const PUBLIC_RELAYS = [
  { name: 'Damus', url: 'wss://relay.damus.io' },
  { name: 'Primal', url: 'wss://relay.primal.net' },
  { name: 'nos.lol', url: 'wss://nos.lol' },
  { name: 'Offchain', url: 'wss://offchain.pub' },
  { name: 'nostr.mom', url: 'wss://nostr.mom' },
] as const;
