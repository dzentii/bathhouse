// Run from frontend after npm run build. All traffic is handled in memory, including Identity.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const browser = await chromium.launch({ channel: process.env.QA_BROWSER || 'chrome', headless: true });
const director = {
  id: 'owner',
  username: 'owner',
  display_name: 'Директор',
  role: 'owner',
  active: true,
  version: 1,
  bath_ids: null,
};
const employee = {
  id: 'worker',
  username: 'worker',
  display_name: 'Заведующий',
  role: 'manager',
  active: true,
  version: 2,
  bath_ids: [1],
  effective_bath_ids: [1],
};
const bath = { id: 1, name: 'Городская баня', active: true, sync_status: 'ready', address: 'Улица', version: 1 };
const start = '2099-01-02T03:00:00Z';
const phone = '+79000000043';
const order = {
  order_number: '10000001',
  id: 'order-1',
  version: 3,
  booking_source: 'web',
  status: 'confirmed',
  amount_kopecks: 250000,
  buyer: {},
  created_at: start,
  server_time: start,
  confirmed_at: start,
  quote: {
    bath_id: 1,
    bath_name: bath.name,
    bath_address: bath.address,
    department_id: 'sauna',
    department_name: 'Сауна',
    mode: 'sauna',
    starts_at: start,
    ends_at: '2099-01-02T05:00:00Z',
    resources: [{ id: 'room-1', label: 'Зал' }],
    guests: [{ category: 'adult', count: 2 }],
    lines: [],
    amount_kopecks: 250000,
    currency: 'RUB',
  },
};
const keys = new Set(),
  errors = [];
let password = randomUUID(),
  resets = 0,
  conflicts = 0,
  recovered = 0,
  reads = 0,
  searches = 0;
let expireNext = false,
  detailsStatus = 200;
const valid = new Set(['prior', 'director']);
const temporary = randomUUID(),
  personal = randomUUID();
async function context(token) {
  const ctx = await browser.newContext({ baseURL: 'http://localhost', viewport: { width: 390, height: 900 } });
  ctx.setDefaultTimeout(7500);
  if (token)
    await ctx.addInitScript((token) => {
      if (location.hostname === 'localhost')
        sessionStorage.setItem('sb-admin-session', JSON.stringify({ token, name: 'QA' }));
    }, token);
  ctx.on('page', (p) => {
    p.on('dialog', (d) => d.accept());
    p.on('pageerror', (e) => errors.push(e.name));
  });
  await ctx.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.hostname !== 'localhost') return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const file = /^\/[\w.-]+\.(js|css)$/.test(url.pathname) ? url.pathname : '/index.html';
      return route.fulfill({
        body: await readFile('dist/frontend/browser' + file),
        contentType: file.endsWith('js') ? 'application/javascript' : file.endsWith('css') ? 'text/css' : 'text/html',
      });
    }
    const path = url.pathname.slice('/api/v1/admin/'.length);
    const json = (data, status = 200) => route.fulfill({ status, json: data });
    const fail = (status, code) => json({ error: { code } }, status);
    const body = req.postDataJSON();
    if (req.method() !== 'GET') {
      const key = req.headers()['x-idempotency-key'];
      if (keys.has(key) || !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(key || ''))
        errors.push('invalid or reused key');
      keys.add(key);
    }
    if (path === 'sessions' && req.method() === 'POST') {
      if (body.username !== employee.username || body.password !== password) return fail(401, 'unauthorized');
      if (employee.password_reset_until) {
        if (Date.parse(employee.password_reset_until) <= Date.now()) return fail(401, 'unauthorized');
        if (!body.new_password) return fail(403, 'password_change_required');
        if (Object.keys(body).sort().join() !== 'new_password,password,username')
          errors.push('unexpected recovery fields');
        password = body.new_password;
        employee.version++;
        delete employee.password_reset_until;
        recovered++;
      }
      const access_token = randomUUID();
      valid.add(access_token);
      return json({ access_token }, 201);
    }
    const auth = req.headers().authorization?.slice(7);
    if (!valid.has(auth)) return fail(401, 'unauthorized');
    const boss = auth === 'director';
    const restricted = auth === 'restricted';
    if (path === 'me')
      return json({
        employee: boss ? director : restricted ? { ...employee, role: 'admin' } : employee,
        session_id: auth,
      });
    if (path === 'baths') return json({ items: [bath] });
    if (path === 'baths/1/departments') return json({ items: [] });
    if (restricted && path === 'orders/foreign') {
      return json({
        ...order,
        id: 'foreign',
        quote: { ...order.quote, bath_id: 2 },
        buyer: { name: 'Ирина', phone },
        ticket_url: '/api/v1/tickets/foreign',
      });
    }
    if (restricted && path === 'orders/foreign/history') return json({ items: [] });
    if (!boss) return fail(403, 'forbidden');
    if (path === 'employees') return json({ items: [director, employee] });
    if (path === 'employees/worker') {
      if (req.method() === 'PATCH') {
        if (Object.keys(body).sort().join() !== 'password,version') errors.push('unexpected reset fields');
        if (employee.version !== body.version) {
          conflicts++;
          return fail(409, 'version_conflict');
        }
        resets++;
        employee.version++;
        employee.password_reset_until = new Date(Date.now() + (expireNext ? -500 : 1800000)).toISOString();
        password = body.password;
        valid.clear();
        valid.add('director');
      }
      return json(employee);
    }
    if (path === 'cashier/shifts') return json({ items: [] });
    if (path === 'orders' && url.searchParams.has('cashier_id')) return json({ items: [] });
    if (path === 'orders') return json({ items: [order] });
    if (path === 'orders/search') {
      searches++;
      if (body.phone !== phone || url.searchParams.has('phone')) errors.push('phone search');
      return json({ items: [order] });
    }
    if (path === 'orders/order-1') {
      reads++;
      if (detailsStatus !== 200) return fail(detailsStatus, 'not_found');
      return json({ ...order, buyer: { name: 'Ирина', phone }, ticket_url: '/api/v1/tickets/current' });
    }
    if (path === 'orders/order-1/settlement') return json({ state: 'ok', refund_enabled: false });
    if (path === 'orders/order-1/payments' || path === 'orders/order-1/history') return json({ items: [] });
    errors.push(path);
    return fail(404, 'unknown');
  });
  return ctx;
}
const button = (p, name) => p.getByRole('button', { name, exact: true });
const resetField = (p) => p.getByLabel(/Временный пароль · 12/);
async function issue(p, secret) {
  await resetField(p).fill(secret);
  await button(p, 'Выдать временный пароль').click();
}
async function login(p, secret) {
  await p.locator('#lg').fill('worker');
  await p.locator('#pw').fill(secret);
  await button(p, 'Войти').click();
}
async function checkPrivate(p) {
  const clean = await p.evaluate(
    (values) => {
      const state = JSON.stringify([localStorage, sessionStorage, location.href]);
      return values.every((v) => !state.includes(v));
    },
    [temporary, personal],
  );
  assert(clean);
}
try {
  const owner = await context('director');
  const tabs = await Promise.all([owner.newPage(), owner.newPage()]);
  const first = await (await context('prior')).newPage();
  const second = await (await context()).newPage();
  await first.goto('/admin/baths');
  await first.getByText(bath.name).waitFor();
  await Promise.all(
    tabs.map(async (p) => {
      await p.goto('/admin/employees');
      await button(p, 'Заведующий · worker').click();
      await resetField(p).waitFor();
    }),
  );
  await resetField(tabs[0]).fill(temporary);
  await button(tabs[0], 'Отмена').click();
  await button(tabs[0], 'Отмена').waitFor({ state: 'detached' });
  assert(!(await resetField(tabs[0]).inputValue()));
  assert.equal(resets, 0);
  await Promise.all(tabs.map((p) => issue(p, temporary)));
  await Promise.all(
    tabs.map((p) =>
      p
        .getByText(/Карточка изменилась|Временный пароль выдан/)
        .first()
        .waitFor(),
    ),
  );
  assert.equal(resets, 1);
  assert.equal(conflicts, 1);
  for (const p of tabs) {
    await p.getByText(/Срок временного пароля до/).waitFor();
    assert(!(await resetField(p).inputValue()));
    await checkPrivate(p);
  }
  await first.evaluate(() => window.dispatchEvent(new Event('focus')));
  await first.waitForURL('**/admin/login*');
  await second.goto('/admin/login');
  await login(first, temporary);
  await button(first, 'Отмена').click();
  assert(!(await first.locator('#pw').inputValue()));
  const workers = [first, second];
  await Promise.all(
    workers.map(async (p) => {
      await login(p, temporary);
      await p.locator('#personal').fill(personal);
      await p.locator('#repeat').fill(personal);
      await checkPrivate(p);
      assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }),
  );
  await Promise.all(workers.map((p) => button(p, 'Сохранить и войти').click()));
  await Promise.all(
    workers.map((p) =>
      p
        .getByText(/Городская баня|временный пароль больше не действует/)
        .first()
        .waitFor(),
    ),
  );
  const successful = workers.filter((p) => p.url().endsWith('/admin/baths'));
  assert.equal(successful.length, 1);
  assert.equal(recovered, 1);
  const retry = workers.find((p) => p !== successful[0]);
  await login(retry, temporary);
  await retry.getByText(/временный пароль больше не действует/).waitFor();
  await login(retry, personal);
  await retry.getByText(bath.name).waitFor();
  await Promise.all(workers.map(checkPrivate));
  const ownerTab = tabs[0];
  await button(ownerTab, 'Заведующий · worker').click();
  await ownerTab.getByText(/Срок временного пароля до/).waitFor({ state: 'detached' });
  expireNext = true;
  const expired = randomUUID();
  await issue(ownerTab, expired);
  await ownerTab
    .getByText(/Срок истёк/)
    .first()
    .waitFor();
  await retry.evaluate(() => window.dispatchEvent(new Event('focus')));
  await retry.waitForURL('**/admin/login*');
  await login(retry, expired);
  await retry.getByText(/временный пароль больше не действует/).waitFor();
  expireNext = false;
  await issue(ownerTab, randomUUID());
  await ownerTab.getByText(/Срок истёк/).waitFor({ state: 'detached' });
  assert.equal(resets, 3);
  console.log('Concurrent reset, recovery, cancellation, expiry and reissue passed');
  await ownerTab.goto('/admin/orders');
  await ownerTab.getByText('№ ' + order.order_number, { exact: true }).first().waitFor();
  await ownerTab.getByLabel('Номер заказа или телефон покупателя').fill(phone);
  await button(ownerTab, 'Найти').click();
  await ownerTab.getByText('Сбросить поиск').waitFor();
  await ownerTab.getByText('№ ' + order.order_number, { exact: true }).first().waitFor();
  assert.equal(searches, 1);
  assert.equal(reads, 0);
  assert.equal(await ownerTab.getByText('Ирина').count(), 0);
  assert.equal(await ownerTab.locator('a[href^="/ticket/"]').count(), 0);
  await ownerTab.getByRole('link', { name: 'Открыть', exact: true }).click();
  await ownerTab.getByText('Ирина', { exact: true }).waitFor();
  await ownerTab.locator('a[href="/ticket/current"]').waitFor();
  assert.equal(reads, 1);
  detailsStatus = 404;
  await ownerTab.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await ownerTab.getByText(/Запись недоступна/).waitFor();
  assert.equal(await ownerTab.getByText('Ирина').count(), 0);
  assert.equal(await ownerTab.locator('a[href^="/ticket/"]').count(), 0);
  valid.add('restricted');
  const limited = await (await context('restricted')).newPage();
  await limited.goto('/admin/orders/foreign');
  await limited.getByText(/Заказ недоступен/).waitFor();
  assert.equal(await limited.getByText('Ирина').count(), 0);
  assert.equal(await limited.locator('a[href^="/ticket/"]').count(), 0);
  assert.equal(await limited.getByRole('link', { name: 'Сотрудники' }).count(), 0);
  await limited.goto('/admin/orders/denied');
  await limited.getByText(/Недостаточно прав/).waitFor();
  assert.deepEqual(errors, []);
  console.log('Search, on-demand details, bath restrictions and 403/404 handling passed');
} finally {
  await browser.close();
}
