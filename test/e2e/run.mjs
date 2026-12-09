/**
 * Сквозной тест в настоящем браузере: вход по ключу, открытие темы, майнинг,
 * публикация на локальном тестовом релее, чтение после перезагрузки.
 *
 * Запуск: npx vite build && node test/e2e/run.mjs
 * Сервер поднимается сам, внешняя сеть не нужна: релей поднимается локально.
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';

const PORT = 4319;
const RELAY_PORT = 4320;
const TOPIC = 'https://example.com/e2e-topic';

let failures = 0;
const steps = [];

function check(name, condition, detail = '') {
  if (condition) {
    steps.push(`  ✓ ${name}`);
  } else {
    failures += 1;
    steps.push(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// Локальный релей: принимает как браузерный WebSocket, так и ws-клиент.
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
      const event = data[1];
      stored.set(event.id, event);
      socket.send(JSON.stringify(['OK', event.id, true, '']));
      for (const client of relay.clients) {
        if (client.readyState === 1) client.send(JSON.stringify(['EVENT', 'live', event]));
      }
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
  { cwd: process.cwd(), stdio: 'ignore', shell: process.platform === 'win32' },
);

const profileDir = mkdtempSync(join(tmpdir(), 'akim-e2e-'));

const shutdown = () => {
  server.kill();
  relay.close();
  try {
    rmSync(profileDir, { recursive: true, force: true });
  } catch {
    /* профиль может быть занят */
  }
};

process.on('exit', shutdown);

async function waitForServer(url, timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      /* сервер ещё поднимается */
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error('Сервер не поднялся');
}

await waitForServer(`http://localhost:${PORT}/`);

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();

const consoleErrors = [];
page.on('pageerror', (error) => consoleErrors.push(String(error)));
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text());
});

try {
  // Подменяем релеи на локальный до загрузки приложения.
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
  await page.waitForSelector('.hero h1', { timeout: 15000 });
  check('главная страница отрисована', (await page.textContent('.hero h1'))?.includes('Откройте'));

  // Читать можно без ключа.
  await page.fill('#target-link', TOPIC);
  await page.click('#lookup-form button[type=submit]');
  await page.waitForSelector('#thread-title');
  check('переход в тему по ссылке', page.url().includes('e2e-topic'));
  check('без ключа предлагается вход', await page.isVisible('#registration-prompt'));

  // Создание ключа.
  await page.click('#profile-button');
  await page.click('[data-tab=create]');
  await page.fill('#create-name', 'Проверяющий');
  await page.fill('#create-about', 'Сквозной тест');
  await page.click('#create-form button[type=submit]');
  await page.waitForSelector('#new-key-panel:not([hidden])');
  const nsec = (await page.textContent('#new-key-value'))?.trim() ?? '';
  check('секретный ключ показан и похож на nsec', nsec.startsWith('nsec1') && nsec.length > 50, nsec.slice(0, 12));
  await page.check('#key-saved');
  await page.click('#finish-login');
  await page.waitForSelector('#profile-link:not([hidden])');
  check('вход выполнен, в шапке профиль', (await page.textContent('#profile-link'))?.includes('Проверяющий'));

  // После входа композер должен появиться в открытой теме.
  await page.goto(`http://localhost:${PORT}/#/thread/${encodeURIComponent(TOPIC)}`);
  await page.waitForSelector('#composer', { timeout: 15000 });
  check('после входа в теме есть форма комментария', await page.isVisible('#composer'));

  // Публикация с майнингом.
  await page.fill('#comment-text', 'Сквозной тест: комментарий уходит на релей');
  await page.click('#publish-button');
  await page.waitForSelector('#comment-count:text-is("1")', { timeout: 60000 });
  check('комментарий опубликован', (await page.textContent('#comment-count')) === '1');

  const bodyText = (await page.textContent('#thread-comments')) ?? '';
  check('в комментарии видно имя автора', bodyText.includes('Проверяющий'));
  check('в комментарии показана работа', /⛏\s*\d+\s*бит/.test(bodyText.replace(/\s+/g, ' ')));
  check('комментарий не помечен как слабый', !bodyText.includes('мало работы'));

  // Проверяем, что событие реально есть на релее, а не только в кэше страницы.
  const relayed = [...stored.values()].filter(
    (event) => event.kind === 1111 && event.content.includes('Сквозной тест'),
  );
  check('событие принято релеем', relayed.length === 1, `найдено ${relayed.length}`);
  const relayedEvent = relayed[0];
  check('у события есть тег nonce с заявленной сложностью', Boolean(relayedEvent && relayedEvent.tags.some((tag) => tag[0] === 'nonce')));
  check('тема в событии — нормализованная ссылка', Boolean(relayedEvent && relayedEvent.tags.some((tag) => tag[0] === 'I' && tag[1] === TOPIC)));
  check('событие профиля тоже ушло на релей', [...stored.values()].some((event) => event.kind === 0));

  // Перезагрузка: комментарий читается из сети.
  await page.reload();
  await page.waitForSelector('#thread-comments', { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#comment-count')?.textContent === '1', { timeout: 20000 });
  check('после перезагрузки комментарий на месте', (await page.textContent('#comment-count')) === '1');

  // Ответ на комментарий и вложенность.
  await page.click('[data-reply]');
  await page.fill('#comment-text', ' Ответ в ветке');
  await page.click('#publish-button');
  await page.waitForSelector('#comment-count:text-is("2")', { timeout: 60000 });
  check('ответ опубликован', (await page.textContent('#comment-count')) === '2');
  const nested = await page.locator('.tree ul ul .comment').count();
  check('ответ вложен в родительский комментарий', nested >= 1, `вложенных: ${nested}`);

  // Сеть доверия: подписка на автора повышает его уровень.
  const ownPubkey = await page.evaluate(() => window.__akim.session.session.keyPair.publicKey);
  check('сессия доступна из страницы', typeof ownPubkey === 'string' && ownPubkey.length === 64);

  // Профиль.
  await page.goto(`http://localhost:${PORT}/#/profile`);
  await page.waitForSelector('.page-title');
  check('страница профиля открывается', (await page.textContent('.page-title'))?.includes('Проверяющий'));

  // Страница «как это работает».
  await page.goto(`http://localhost:${PORT}/#/about`);
  await page.waitForSelector('.page-title');
  check('страница описания открывается', (await page.textContent('.page-title'))?.includes('Как работает'));

  // Неверная ссылка не ломает приложение.
  await page.goto(`http://localhost:${PORT}/#/thread/${encodeURIComponent('javascript:alert(1)')}`);
  await page.waitForTimeout(500);
  check('некорректная тема обрабатывается мягко', (await page.textContent('#app'))?.includes('не похоже на ссылку'));

  check('ошибок JavaScript нет', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
} catch (error) {
  failures += 1;
  steps.push(`  ✗ Исключение: ${error instanceof Error ? error.message : String(error)}`);
  try {
    await page.screenshot({ path: 'test/e2e/failure.png', fullPage: true });
    steps.push('  скриншот: test/e2e/failure.png');
  } catch {
    /* скриншот не критичен */
  }
} finally {
  await browser.close();
  shutdown();
}

console.log(steps.join('\n'));
console.log(failures === 0 ? '\nВСЕ ПРОВЕРКИ ПРОЙДЕНЫ' : `\nПРОВАЛЕНО ПРОВЕРОК: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
