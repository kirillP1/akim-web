import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { createKeyPair, keyPairFromSecret } from '../../src/nostr/keys';
import { signEvent, verifyEvent, type NostrEvent } from '../../src/nostr/event';
import { buildCommentEvent, parseComment } from '../../src/nostr/comments';
import { applyMined, mineSync, verifyWork } from '../../src/nostr/pow';
import { RelayPool } from '../../src/nostr/relay';
import { normaliseTopicUrl } from '../../src/lib/topic';
import { computeTrust } from '../../src/trust/graph';
import { checkAdmission, requiredDifficulty } from '../../src/trust/policy';

/**
 * Мини-релей: принимает EVENT, отвечает OK и отдаёт события по REQ.
 * Проверяет полный путь клиента без внешней сети.
 */
class TestRelay {
  readonly server: WebSocketServer;
  readonly events = new Map<string, NostrEvent>();
  readonly received: NostrEvent[] = [];
  private readonly sockets = new Set<WsSocket>();
  readonly port: number;

  constructor(port = 0) {
    this.server = new WebSocketServer({ port });
    this.port = (this.server.address() as { port: number }).port;
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('message', (raw) => this.handle(socket, raw.toString()));
      socket.on('close', () => this.sockets.delete(socket));
    });
  }

  get url(): string {
    return `ws://127.0.0.1:${this.port}`;
  }

  private handle(socket: WsSocket, raw: string): void {
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(data)) return;
    if (data[0] === 'EVENT' && data[1]) {
      const event = data[1] as NostrEvent;
      if (!verifyEvent(event)) {
        const fallbackId = typeof (event as { id?: unknown }).id === 'string' ? (event as { id: string }).id : '';
        socket.send(JSON.stringify(['OK', fallbackId, false, 'invalid: signature']));
        return;
      }
      this.events.set(event.id, event);
      this.received.push(event);
      socket.send(JSON.stringify(['OK', event.id, true, '']));
      for (const other of this.sockets) {
        other.send(JSON.stringify(['EVENT', 'live', event]));
      }
      return;
    }
    if (data[0] === 'REQ' && typeof data[1] === 'string') {
      const filters = data.slice(2) as Array<Record<string, unknown>>;
      for (const event of this.events.values()) {
        if (filters.some((filter) => matches(filter, event))) {
          socket.send(JSON.stringify(['EVENT', data[1], event]));
        }
      }
      socket.send(JSON.stringify(['EOSE', data[1]]));
    }
  }

  close(): void {
    for (const socket of this.sockets) socket.terminate();
    this.server.close();
  }
}

function matches(filter: Record<string, unknown>, event: NostrEvent): boolean {
  if (Array.isArray(filter.kinds) && !filter.kinds.includes(event.kind)) return false;
  for (const [key, value] of Object.entries(filter)) {
    if (!key.startsWith('#') || !Array.isArray(value)) continue;
    const names = event.tags.filter((tag) => tag[0] === key.slice(1)).map((tag) => tag[1]);
    if (!value.some((item) => names.includes(item as string))) return false;
  }
  return true;
}

const relay = new TestRelay();
let pool: RelayPool;

beforeAll(() => {
  pool = new RelayPool([relay.url]);
  pool.connect();
});

afterAll(() => {
  pool.close();
  relay.close();
});

function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error('Таймаут ожидания'));
        return;
      }
      setTimeout(tick, 25);
    };
    tick();
  });
}

describe('полный путь: майнинг → подпись → релей → чтение', () => {
  const author = createKeyPair();
  const topic = normaliseTopicUrl('https://example.com/integration')!;

  it('публикует комментарий с работой и получает подтверждение релея', async () => {
    await waitFor(() => pool.states().some((state) => state.status === 'open'));

    const draft = buildCommentEvent({ topic, content: 'Интеграционный тест' }, author.publicKey);
    const mined = mineSync(draft, { target: 8 });
    expect(mined).not.toBeNull();
    const signed = signEvent(applyMined(draft, mined!), author.secretKey);

    expect(verifyEvent(signed)).toBe(true);
    expect(verifyWork(signed, 8)).toBeGreaterThanOrEqual(8);

    const report = await pool.publish(signed);
    expect(report.ok).toBe(true);
    expect(report.accepted).toBe(1);
    expect(relay.events.has(signed.id)).toBe(true);
  });

  it('находит опубликованное событие через подписку по теме', async () => {
    await waitFor(() => relay.events.size > 0);
    const received: NostrEvent[] = [];
    const off = pool.onEvent((event) => received.push(event));
    const handle = pool.subscribe([{ kinds: [1111], '#I': [topic.id] }]);
    await waitFor(() => received.length > 0);
    handle.close();
    off();

    const parsed = parseComment(received[0] as NostrEvent);
    expect(parsed?.content).toBe('Интеграционный тест');
    expect(parsed?.topic).toBe(topic.id);
  });

  it('релей отвергает событие с подделанной подписью', async () => {
    const draft = buildCommentEvent({ topic, content: 'подделка' }, author.publicKey);
    const signed = signEvent(draft, author.secretKey);
    const forged = { ...signed, content: 'подмена' };
    const report = await pool.publish(forged as NostrEvent);
    // Клиент проверяет подпись у себя, поэтому до релея событие даже не доходит.
    expect(report.ok).toBe(false);
    expect(relay.events.has(forged.id)).toBe(false);
  });

  it('политика: своему ключу нужно меньше работы, чем незнакомцу', () => {
    const trustedSnapshot = computeTrust({
      root: author.publicKey,
      follows: new Map([[author.publicKey, []]]),
    });
    const own = requiredDifficulty(trustedSnapshot, author.publicKey);
    const stranger = requiredDifficulty(trustedSnapshot, 'f'.repeat(64));
    expect(own).toBeLessThan(stranger);

    const admitted = checkAdmission(
      trustedSnapshot,
      { id: 'x', pubkey: author.publicKey, tags: [['nonce', '0', String(own)]] },
      own,
    );
    expect(admitted.accepted).toBe(true);
  });

  it('чужой ключ восстанавливается из nsec и остаётся тем же', () => {
    const restored = keyPairFromSecret(author.secretKey);
    expect(restored.publicKey).toBe(author.publicKey);
    expect(restored.npub).toBe(author.npub);
  });
});
