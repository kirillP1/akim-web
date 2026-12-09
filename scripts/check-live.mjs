/**
 * Проверка живой страницы на GitHub Pages: приложение реально работает,
 * релеи подключаются, комментарии читаются из сети.
 */

import { chromium } from 'playwright';

const URL = 'https://kirillp1.github.io/akim-web/';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on('pageerror', (error) => errors.push(String(error)));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});

await page.goto(URL, { waitUntil: 'load' });
await page.waitForSelector('.hero h1', { timeout: 20000 });
console.log('заголовок:', (await page.textContent('.hero h1'))?.replace(/\s+/g, ' ').trim());

await page.waitForTimeout(9000);

const stats = await page.evaluate(() => {
  const store = window.__akim?.store;
  if (!store) return null;
  return {
    ...store.stats(),
    relays: store.getRelayStates().map((r) => [r.url, r.status]),
  };
});
console.log('состояние:', JSON.stringify(stats));

const cards = await page.locator('.card').count();
console.log('карточек тем на главной:', cards);

// Открываем первую тему, если она есть.
if (cards > 0) {
  await page.click('.card');
  await page.waitForSelector('#thread-title', { timeout: 15000 });
  await page.waitForTimeout(4000);
  console.log('тема:', (await page.textContent('.page-title'))?.trim());
  console.log('комментариев:', await page.textContent('#comment-count'));
  const body = (await page.textContent('#thread-comments'))?.replace(/\s+/g, ' ').slice(0, 160);
  console.log('фрагмент:', body);
}

console.log('ошибки:', errors.length ? errors.slice(0, 3) : 'нет');
await page.screenshot({ path: 'test/screenshots/live-pages.png', fullPage: true });
await browser.close();
process.exit(errors.length === 0 && stats ? 0 : 1);
