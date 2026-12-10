/**
 * Сквозной тест в настоящем браузере: вход по ключу, открытие темы, майнинг,
 * публикация на локальном тестовом релее, чтение после перезагрузки.
 *
 * Запуск: npx vite build && node test/e2e/run.mjs
 * Сервер поднимается сам, внешняя сеть не нужна: релей поднимается локально.
 */

import { spawn } from 'node:child_process';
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
const requests = [];
let rejectComment = false;

relay.on('connection', (socket) => {
  socket.subscriptions = new Map();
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
      if (rejectComment && event.kind === 1111) {
        socket.send(JSON.stringify(['OK', event.id, false, 'blocked: test policy']));
        return;
      }
      stored.set(event.id, event);
      socket.send(JSON.stringify(['OK', event.id, true, '']));
      for (const client of relay.clients) {
        if (client.readyState !== 1) continue;
        for (const [id, filters] of client.subscriptions) {
          if (filters.some((filter) => matches(filter, event))) client.send(JSON.stringify(['EVENT', id, event]));
        }
      }
      return;
    }
    if (data[0] === 'REQ' && typeof data[1] === 'string') {
      const filters = data.slice(2);
      requests.push(filters);
      socket.subscriptions.set(data[1], filters);
      for (const event of stored.values()) {
        if (filters.some((filter) => matches(filter, event))) {
          socket.send(JSON.stringify(['EVENT', data[1], event]));
        }
      }
      socket.send(JSON.stringify(['EOSE', data[1]]));
      return;
    }
    if (data[0] === 'CLOSE') socket.subscriptions.delete(data[1]);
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
  process.execPath,
  ['node_modules/vite/bin/vite.js', 'preview', '--port', String(PORT), '--strictPort'],
  { cwd: process.cwd(), stdio: 'ignore' },
);

const shutdown = () => {
  server.kill();
  relay.close();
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

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE });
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
      if (!localStorage.getItem('akim-web.settings')) {
        localStorage.setItem(
          'akim-web.settings',
          JSON.stringify({ relays: [relayUrl], sort: 'trust' }),
        );
      }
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
  check('при недоступном источнике доверия видно «Нет данных»', bodyText.includes('Нет данных'));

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

  rejectComment = true;
  await page.fill('#comment-text', 'Релей отклоняет комментарий');
  await page.click('#publish-button');
  await page.getByText('Ни один релей не принял комментарий.', { exact: false }).waitFor();
  check('отклонённый комментарий остался черновиком', await page.inputValue('#comment-text') === 'Релей отклоняет комментарий');
  check('отклонённый комментарий отсутствует в ленте', await page.textContent('#comment-count') === '2');
  rejectComment = false;

  // Профиль.
  await page.goto(`http://localhost:${PORT}/#/profile`);
  await page.waitForSelector('.page-title');
  check('страница профиля открывается', (await page.textContent('.page-title'))?.includes('Проверяющий'));
  const did = 'did:cybercore:e2e_agent';
  await page.click('[data-open=profile]');
  await page.fill('#profile-did', did);
  await page.click('#profile-form button[type=submit]');
  await page.getByText(did, { exact: true }).waitFor();
  check('DID сохранён в профиле на релее', [...stored.values()].some((event) =>
    event.kind === 0 && JSON.parse(event.content).cybercore_did === did));

  const peer = await browser.newContext();
  const reader = await peer.newPage();
  const homeUrl = `http://localhost:${PORT}/`;
  const threadUrl = `http://localhost:${PORT}/#/thread/${encodeURIComponent(TOPIC)}`;
  const relayUrl = `ws://127.0.0.1:${RELAY_PORT}`;
  try {
    await reader.routeWebSocket((url) => url.hostname === 'relay.primal.net', () => {});
    await reader.goto(homeUrl);
    await reader.waitForSelector('#relay-count:text-is("Релеи 0/0")');
    check('новый браузер начинает без выбранных релеев', true);
    await reader.click('#relay-button');
    await reader.fill('#relay-search', 'Primal');
    check('каталог отфильтровал публичные релеи по названию',
      await reader.locator('#relay-catalog li').count() === 1);
    await reader.getByRole('button', { name: 'Добавить релей Primal' }).click();
    await reader.locator('#relay-list').getByText('wss://relay.primal.net', { exact: true }).waitFor();
    check('релей из каталога добавляется в личный список', true);
    await reader.getByRole('button', { name: 'Удалить релей wss://relay.primal.net' }).click();

    await reader.fill('#relay-url', relayUrl);
    await reader.click('#relay-form button[type=submit]');
    await reader.waitForSelector('#relay-list .relay-state:text-is("подключён")');
    await reader.keyboard.press('Escape');
    check('главная не показывает уже существующие темы подключённого релея',
      await reader.locator('.cards .card').count() === 0);
    await reader.click('#relay-button');
    await reader.click('[data-remove-relay]');
    await reader.keyboard.press('Escape');

    await reader.goto(threadUrl);
    await reader.waitForSelector('#comment-count:text-is("0")');
    await reader.click('#relay-button');
    await reader.fill('#relay-url', relayUrl);
    await reader.click('#relay-form button[type=submit]');
    await reader.waitForSelector('#relay-list .relay-state:text-is("подключён")');
    await reader.keyboard.press('Escape');
    await reader.waitForSelector('#comment-count:text-is("2")');
    check('новый релей заполняет открытую ветку в браузере с пустым кэшем', true);
    check('запросы комментариев ограничены явно открытой ссылкой',
      requests.flat().filter(({ kinds }) => kinds?.includes(1111)).every((filter) =>
        filter['#I']?.[0] === TOPIC || filter['#i']?.[0] === TOPIC));

    await reader.goto(homeUrl);
    await reader.locator('.cards .card').waitFor();
    check('на главной сохранена только открытая пользователем тема', await reader.locator('.cards .card').count() === 1);
    await reader.locator('.cards .card').click();

    await reader.click('#profile-button');
    await reader.locator('#login-form input[name=key]').fill(nsec);
    await reader.click('#login-form button[type=submit]');
    await reader.click('#profile-link');
    await reader.getByText(did, { exact: true }).waitFor();
    check('при входе тем же ключом в другом браузере DID загружается с релея', true);

    await reader.goto(threadUrl);
    await page.goto(threadUrl);
    const commentSelector = '#comment-' + relayedEvent.id;
    await reader.locator(commentSelector + ' [data-reaction="+"]').click();
    await page.locator(commentSelector + ' [data-reaction="+"][aria-pressed=true]').waitFor();
    await reader.locator(commentSelector + ' [data-reaction="-"]').click();
    await page.locator(commentSelector + ' [data-reaction="-"][aria-pressed=true]').waitFor();
    check('реакции доходят до другого браузера, смена голоса снимает лайк',
      (await page.locator(commentSelector + ' [data-reaction="+"]').getAttribute('aria-pressed')) === 'false');
    check('лайк и дизлайк сохранены как события Nostr',
      [...stored.values()].filter((event) => event.kind === 7).length === 2);

    await reader.click('#relay-button');
    await reader.click('[data-remove-relay]');
    await reader.getByText('Список релеев пуст.', { exact: true }).waitFor();
    await reader.reload();
    check('удаление релея сохраняется после перезагрузки', await reader.textContent('#relay-count') === 'Релеи 0/0');
  } finally {
    await peer.close();
  }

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
