/**
 * Проверка публикации на живых релеях: подключается напрямую к релеям и
 * запрашивает комментарии по теме. Нужна, чтобы не верить локальному кэшу.
 */

import WebSocket from 'ws';

const topic = process.argv[2] ?? 'https://example.com/test-akim';
const relays = ['wss://nos.lol', 'wss://relay.damus.io', 'wss://nostr.mom', 'wss://relay.primal.net'];

const found = new Map();

function query(url) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      try { socket.close(); } catch { /* ignore */ }
      resolve();
    };
    const socket = new WebSocket(url, { handshakeTimeout: 10000 });
    const timer = setTimeout(done, 9000);
    socket.on('open', () => {
      socket.send(JSON.stringify(['REQ', 'check', { kinds: [1111], '#I': [topic], limit: 20 }]));
    });
    socket.on('message', (raw) => {
      let data;
      try { data = JSON.parse(raw.toString()); } catch { return; }
      if (!Array.isArray(data)) return;
      if (data[0] === 'EVENT' && data[2]?.kind === 1111) {
        found.set(data[2].id, { event: data[2], relay: url });
      }
      if (data[0] === 'EOSE') { clearTimeout(timer); done(); }
    });
    socket.on('error', () => { clearTimeout(timer); done(); });
    socket.on('close', () => { clearTimeout(timer); done(); });
  });
}

const results = await Promise.all(relays.map((url) => query(url).then(() => url).catch(() => url)));
console.log(`Опрошено релеев: ${results.length}`);
console.log(`Найдено комментариев к теме ${topic}: ${found.size}`);
for (const [id, { event, relay }] of found) {
  console.log(`- ${id.slice(0, 16)}… от ${event.pubkey.slice(0, 12)}… [${relay}] nonce=${(event.tags.find((t) => t[0] === 'nonce') ?? []).slice(1).join('/')}`);
  console.log(`  «${event.content.slice(0, 80)}»`);
}
process.exit(found.size > 0 ? 0 : 1);
