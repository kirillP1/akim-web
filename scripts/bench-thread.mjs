/**
 * Замер отрисовки большой темы: при каждом новом событии перерисовывается весь
 * список, и на 700+ комментариях это может стать заметным.
 */

import { chromium } from 'playwright';

const URL = 'https://kirillp1.github.io/akim-web/';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
await page.goto(URL);
await page.waitForSelector('.hero h1');
await page.waitForTimeout(8000);

const topic = await page.evaluate(() => {
  const store = window.__akim.store;
  const list = store.topics();
  const biggest = list.sort((a, b) => b.count - a.count)[0];
  return biggest ? biggest.topic.id : null;
});
console.log('тема:', topic);

await page.goto(`${URL}#/thread/${encodeURIComponent(topic)}`);
await page.waitForSelector('#comment-count');
await page.waitForTimeout(12000);

const measure = await page.evaluate(() => {
  const count = document.querySelector('#comment-count')?.textContent;
  const nodes = document.querySelectorAll('.comment').length;
  const started = performance.now();
  const container = document.querySelector('#thread-comments');
  const html = container.innerHTML;
  const rebuild = performance.now() - started;
  return { count, nodes, rebuildMs: Math.round(rebuild), htmlKb: Math.round(html.length / 1024) };
});
console.log('замер:', JSON.stringify(measure));

// Сколько времени занимает полная перерисовка после события.
const full = await page.evaluate(async () => {
  const store = window.__akim.store;
  const started = performance.now();
  store.ingest({
    id: 'f'.repeat(64),
    pubkey: 'a'.repeat(64),
    created_at: Math.floor(Date.now() / 1000),
    kind: 1111,
    tags: [['I', location.hash.split('/').slice(2).join('/')]],
    content: 'пробное событие',
    sig: 'b'.repeat(128),
  });
  await new Promise((r) => setTimeout(r, 0));
  return Math.round(performance.now() - started);
});
console.log('полная перерисовка после события, мс:', full);

await browser.close();
