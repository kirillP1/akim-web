/**
 * Проверка сети доверия в настоящем браузере: доверие считается из графа
 * подписок и меняет требуемую работу. Сеть локальная, релей локальный.
 *
 * Запуск: npx vite build && node test/e2e/trust.mjs
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';

const PORT = 4321;
const RELAY_PORT = 4322;

let failures = 0;
const steps = [];
const check = (name, ok, detail = '') => {
  if (ok) steps.push(`  ✓ ${name}`);
  else {
    failures += 1;
    steps.push(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

// Локальный релей с поддержкой kind 3 (список подписок).
const relay = new WebSocketServer({ port: RELAY_PORT });
const stored = new Map();

relay.on('connection', (socket) => {
  socket.on('message', (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!Array.isArray(data)) return;
    if (data[0] === 'EVENT' && data[1]) {
      stored.set(data[1].id, data[1]);
      socket.send(JSON.stringify(['OK', data[1].id, true, '']));
      return;
    }
    if (data[0] === 'REQ' && typeof data[1] === 'string') {
      const filters = data.slice(2);
      for (const event of stored.values()) {
        if (filters.some((filter) => matches(filter, event))) {
          socket.send(JSON.stringify(['EVENT', data[1], event]));
        }
      }
      socket.send(JSON.stringify(['EOSE', data[1]]));
    }
  });
});

function matches(filter, event) {
  if (Array.isArray(filter.kinds) && !filter.kinds.includes(event.kind)) return false;
  if (Array.isArray(filter.authors) && !filter.authors.includes(event.pubkey)) return false;
  for (const [key, value] of Object.entries(filter)) {
    if (!key.startsWith('#') || !Array.isArray(value)) continue;
    const values = event.tags.filter((tag) => tag[0] === key.slice(1)).map((tag) => tag[1]);
    if (!value.some((item) => values.includes(item))) return false;
  }
  return true;
}

const server = spawn(
  process.platform === 'win32' ? 'npx.cmd' : 'npx',
  ['vite', 'preview', '--port', String(PORT), '--strictPort'],
  { stdio: 'ignore', shell: process.platform === 'win32' },
);
const profileDir = mkdtempSync(join(tmpdir(), 'akim-trust-'));
const shutdown = () => {
  server.kill();
  relay.close();
  try {
    rmSync(profileDir, { recursive: true, force: true });
  } catch {
    /* профиль занят */
  }
};
process.on('exit', shutdown);

for (let attempt = 0; attempt < 60; attempt += 1) {
  try {
    if ((await fetch(`http://localhost:${PORT}/`)).ok) break;
  } catch {
    /* сервер поднимается */
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on('pageerror', (error) => errors.push(String(error)));

try {
  await page.addInitScript(
    ({ relayUrl }) => {
      localStorage.setItem(
        'akim-web.settings',
        JSON.stringify({ relays: [relayUrl], sort: 'trust', hideUntrusted: false, showLowWork: true }),
      );
    },
    { relayUrl: `ws://127.0.0.1:${RELAY_PORT}` },
  );

  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForSelector('.hero h1');

  // Второй ключ создаём в отдельной вкладке: так проверяется настоящий путь через UI.
  const friendPage = await browser.newPage();
  await friendPage.addInitScript(
    ({ relayUrl }) => {
      localStorage.setItem(
        'akim-web.settings',
        JSON.stringify({ relays: [relayUrl], sort: 'trust', hideUntrusted: false, showLowWork: true }),
      );
    },
    { relayUrl: `ws://127.0.0.1:${RELAY_PORT}` },
  );
  await friendPage.goto(`http://localhost:${PORT}/`);
  await friendPage.waitForSelector('.hero h1');
  await friendPage.click('#profile-button');
  await friendPage.click('[data-tab=create]');
  await friendPage.fill('#create-name', 'Друг');
  await friendPage.click('#create-form button[type=submit]');
  await friendPage.waitForSelector('#new-key-panel:not([hidden])');
  const friendNsec = (await friendPage.textContent('#new-key-value'))?.trim() ?? '';
  await friendPage.check('#key-saved');
  await friendPage.click('#finish-login');

  const topic = 'https://example.com/trust-e2e';
  await friendPage.goto(`http://localhost:${PORT}/#/thread/${encodeURIComponent(topic)}`);
  await friendPage.waitForSelector('#composer', { timeout: 20000 });
  await friendPage.fill('#comment-text', 'Комментарий друга');
  await friendPage.click('#publish-button');
  await friendPage.waitForSelector('#comment-count:text-is("1")', { timeout: 60000 });
  check('другой ключ опубликовал комментарий', true);

  // Я открываю ту же тему: комментарий виден, но сеть доверия ещё не построена —
  // уровней доверия нет, работа видна как факт о событии.
  await page.goto(`http://localhost:${PORT}/#/thread/${encodeURIComponent(topic)}`);
  await page.waitForFunction(() => document.querySelector('#comment-count')?.textContent === '1', { timeout: 30000 });
  const beforeText = (await page.textContent('.comment')) ?? '';
  check('без входа имя автора видно', beforeText.includes('Друг'), beforeText.slice(0, 80));
  check('без входа уровень доверия не показан', !beforeText.includes('неизвестный'), beforeText.slice(0, 80));
  check('без входа нет пометки о недостаточной работе', !beforeText.includes('мало работы'));
  check('работа показана как факт о событии', /⛏\s*\d+\s*бит/.test(beforeText.replace(/\s+/g, ' ')), beforeText.slice(0, 80));

  // Вхожу своим ключом и подписываюсь на друга.
  await page.click('#profile-button');
  await page.click('[data-tab=create]');
  await page.fill('#create-name', 'Я');
  await page.click('#create-form button[type=submit]');
  await page.waitForSelector('#new-key-panel:not([hidden])');
  await page.check('#key-saved');
  await page.click('#finish-login');
  await page.waitForSelector('#profile-link:not([hidden])');

  await page.goto(`http://localhost:${PORT}/#/thread/${encodeURIComponent(topic)}`);
  await page.waitForSelector('.comment [data-follow]', { timeout: 30000 });
  await page.click('.comment [data-follow]');

  // После подписки автор должен стать доверенным, а требуемая работа — упасть.
  await page.waitForFunction(
    () => {
      const text = document.querySelector('.comment')?.textContent ?? '';
      return text.includes('доверенный');
    },
    { timeout: 30000 },
  );
  const afterText = (await page.textContent('.comment')) ?? '';
  check('после подписки автор — доверенный', afterText.includes('доверенный'));
  check('пометка «мало работы» исчезла', !afterText.includes('мало работы'));
  check('требование для доверенного — минимальные 8 бит', afterText.includes('8 бит'), afterText.replace(/\s+/g, ' ').slice(0, 120));

  // Требование к работе проверяем через композер: у доверенного автора подсказка короче.
  const hint = (await page.textContent('#compose-identity')) ?? '';
  check('подсказка в композере не пугает ожиданием', !hint.includes('примерно'), hint);

  // Список подписок должен уйти на релей как kind 3.
  await page.waitForTimeout(1500);
  const contacts = [...stored.values()].filter((event) => event.kind === 3);
  check('список подписок опубликован на релей', contacts.length >= 1, `найдено ${contacts.length}`);
  check(
    'в списке подписок есть ключ друга',
    contacts.some((event) => event.tags.some((tag) => tag[0] === 'p')),
  );

  // Проверяем, что граф доверия действительно построен в состоянии приложения.
  const snapshot = await page.evaluate(() => {
    const trust = window.__akim.store.trust;
    return { size: trust.size, nodes: trust.nodes.slice(0, 5).map((node) => ({ trust: node.trust, distance: node.distance })) };
  });
  check('граф доверия не пуст', snapshot.size >= 2, `узлов: ${snapshot.size}`);
  check('есть узел на расстоянии 1', snapshot.nodes.some((node) => node.distance === 1));

  check('ошибок JavaScript нет', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (error) {
  failures += 1;
  steps.push(`  ✗ Исключение: ${error instanceof Error ? error.message : String(error)}`);
  try {
    await page.screenshot({ path: 'test/e2e/trust-failure.png', fullPage: true });
  } catch {
    /* не критично */
  }
} finally {
  await browser.close();
  shutdown();
}

console.log(steps.join('\n'));
console.log(failures === 0 ? '\nВСЕ ПРОВЕРКИ ПРОЙДЕНЫ' : `\nПРОВАЛЕНО ПРОВЕРОК: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
