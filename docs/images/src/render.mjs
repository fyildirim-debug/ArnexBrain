// Renders the README figures: node docs/images/src/render.mjs (needs Playwright with Chromium).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const here = path.dirname(fileURLToPath(import.meta.url));
const figures = [
  ['hero', 1280, 640, 'jpeg'],
  ['architecture', 1600, 900],
  ['memory-flow', 1600, 850],
  ['conversation', 1280, 640],
];
const browser = await chromium.launch();
for (const [name, width, height, type = 'png'] of figures) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 });
  await page.goto(`file://${path.join(here, `${name}.html`)}`);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
  const ext = type === 'jpeg' ? 'jpg' : 'png';
  await page.screenshot({ path: path.join(here, '..', `${name}.${ext}`), type, ...(type === 'jpeg' ? { quality: 88 } : {}) });
  await page.close();
  console.log(name);
}
await browser.close();
