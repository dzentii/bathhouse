// Run against a local HTTP stand. Supply QA_URL, QA_USER and QA_PASSWORD in the environment.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
const url = new URL(process.env.QA_URL || 'http://127.0.0.1:18082');
assert(['localhost', '127.0.0.1'].includes(url.hostname), 'Use a local stand');
assert(process.env.QA_USER && process.env.QA_PASSWORD, 'Set QA_USER and QA_PASSWORD');
const browser = await chromium.launch({ channel: process.env.QA_BROWSER || 'chrome', headless: true });
try {
  const page = await browser.newPage({ baseURL: url.origin });
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.name + ' ' + err.message.slice(0, 100)));
  page.on('response', (r) => {
    if (r.status() >= 400 && r.url().includes('/api/v1/admin/'))
      errors.push(r.status() + ' ' + new URL(r.url()).pathname);
  });
  await page.goto('/admin/login');
  await page.locator('#lg').fill(process.env.QA_USER);
  await page.locator('#pw').fill(process.env.QA_PASSWORD);
  await page.getByRole('button', { name: 'Войти' }).click();
  try {
    await page.locator('app-admin-layout nav.side').waitFor();
  } catch (error) {
    console.error('Login failed', new URL(page.url()).pathname, errors);
    throw error;
  }
  const links = await page.locator('nav.side a').evaluateAll((nodes) => nodes.map((a) => a.getAttribute('href')));
  assert(links.length);
  for (const link of [...links, '/admin/baths/new', '/admin/baths/1', '/', '/banya/1']) {
    if (link.includes('/baths/') && !links.includes('/admin/employees')) continue;
    const response = await page.goto(link, { waitUntil: 'networkidle' });
    assert.equal(response.status(), 200);
    assert.equal(new URL(page.url()).pathname, link);
    await page.locator('h1').first().waitFor();
    const alerts = await page.locator('[role="alert"]').allTextContents();
    if (alerts.length) errors.push([link, alerts.join(' ').slice(0, 120)]);
    for (const width of [360, 390, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (overflow > 1) errors.push([link, width, 'overflow', overflow]);
    }
    console.log(link);
  }
  const missing = await page.request.get('/admin/unknown-section');
  assert.equal(missing.status(), 404);
  assert.deepEqual(errors, []);
  console.log('Smoke passed, including 404 and four viewport widths.');
} finally {
  await browser.close();
}
