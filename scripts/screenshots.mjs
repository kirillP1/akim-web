/**
 * Скриншоты основных экранов для визуальной проверки.
 * Запуск: node scripts/screenshots.mjs [baseUrl]
 */

import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const base = process.argv[2] ?? 'http://localhost:4173/';
const outDir = 'test/screenshots';
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 2 });

await page.goto(base);
await page.waitForSelector('.hero h1');
await page.waitForTimeout(3500);
await page.screenshot({ path: `${outDir}/01-home.png`, fullPage: true });
console.log('01-home.png');

// Создаём ключ, чтобы снять экраны с сессией.
await page.click('#profile-button');
await page.waitForTimeout(200);
await page.click('[data-tab=create]');
await page.fill('#create-name', 'Алиса');
await page.fill('#create-about', 'Читаю и пишу в Ветке');
await page.click('#create-form button[type=submit]');
await page.waitForSelector('#new-key-panel:not([hidden])');
await page.screenshot({ path: `${outDir}/02-new-key.png` });
console.log('02-new-key.png');
await page.check('#key-saved');
await page.click('#finish-login');

await page.goto(`${base}#/thread/${encodeURIComponent('https://example.com/e2e-topic')}`);
await page.waitForSelector('#composer', { timeout: 20000 });
await page.waitForTimeout(2500);
await page.screenshot({ path: `${outDir}/03-thread.png`, fullPage: true });
console.log('03-thread.png');

await page.goto(`${base}#/about`);
await page.waitForSelector('.page-title');
await page.waitForTimeout(600);
await page.screenshot({ path: `${outDir}/04-about.png`, fullPage: true });
console.log('04-about.png');

await page.click('#profile-button').catch(() => {});
await page.evaluate(() => document.querySelector('[data-open=trust]')?.click());
await page.waitForTimeout(600);
await page.screenshot({ path: `${outDir}/05-trust.png` });
console.log('05-trust.png');

// Мобильный вид.
await page.setViewportSize({ width: 390, height: 844 });
await page.goto(base);
await page.waitForTimeout(2500);
await page.screenshot({ path: `${outDir}/06-mobile.png`, fullPage: true });
console.log('06-mobile.png');

await browser.close();
