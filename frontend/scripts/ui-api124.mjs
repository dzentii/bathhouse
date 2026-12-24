// Run after npm run build. Chrome only sees local build assets and simulated API responses.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const browser = await chromium.launch({ channel: process.env.QA_BROWSER || 'chrome', headless: true });
const context = await browser.newContext({ baseURL: 'http://localhost', viewport: { width: 390, height: 900 } });
context.setDefaultTimeout(6000);
const errors = [];
const id = '00000000-0000-4000-8000-000000000001';
const revision = '11111111-2222-4333-8444-555555555555';
const time = (min) => new Date(Date.now() + min * 60000).toISOString();
const starts_at = time(-10),
  ends_at = time(50);
const scope = { bath_id: 1, department_id: 'a' };
const visit = {
  ...scope,
  starts_at,
  ends_at,
  bath_name: 'Баня',
  department_name: 'Зал',
  mode: 'session',
  amount_kopecks: 50000,
  resources: [{ label: '12' }, { label: '31' }],
  guests: [
    { category: 'adult', count: 2 },
    { age: 4, count: 1 },
  ],
  lines: [],
  admission_groups: [
    { guardian_seat: 1, guests: 2, minor_ages: [4], seat_indices: [1], amount_kopecks: 25000 },
    { guardian_seat: 2, guests: 1, seat_indices: [2], amount_kopecks: 25000 },
  ],
};
const order = {
  id,
  status: 'confirmed',
  booking_source: 'web',
  version: 7,
  created_at: time(-100),
  confirmed_at: time(-50),
  quote: visit,
  selection: visit,
  buyer: {},
  amount_kopecks: 50000,
  server_time: time(0),
  payment: { status: 'accepted', paid_kopecks: 50000 },
  ticket_url: '/api/v1/tickets/first',
};
const manual = '0123456789ABCDEFGHJKMNPQ';
const input = '012345-6789ab cdefgh jkmnpq';
const qr = 'BAN3.' + id + '.1.2.test';
const ticket = {
  order_id: id,
  paid_at: order.confirmed_at,
  visit,
  status: 'confirmed',
  test_mode: true,
  manual_code: 'Z'.repeat(24),
  seat_passes: [
    { seat_index: 1, manual_code: manual, verification_code: qr },
    { seat_index: 2, verification_code: 'test2' },
  ],
};
const attendance = {
  expected_guests: 3,
  entered_guests: 2,
  inside_guests: 2,
  late_guests: 2,
  overdue_guests: 2,
  no_show_guests: 1,
};
let role = 'controller',
  inside = false,
  changed = false,
  replayKey,
  startLost = false;
let revisionNow = revision;
const reissues = [],
  corrections = [],
  actions = [];
const row = {
  ...scope,
  order_id: id,
  entered_at: time(-5),
  exited_at: null,
  scheduled_end: ends_at,
  guests: 2,
  seat_index: 1,
  overtime_seconds: 0,
  overtime_kopecks: 0,
};
const empty = { items: [] };
context.on('page', (p) => p.on('pageerror', (e) => errors.push(e.name)));
await context.addInitScript((orderId) => {
  if (location.hostname !== 'localhost') return;
  localStorage.setItem('sb-order-access', JSON.stringify({ [orderId]: 'owner' }));
  sessionStorage.setItem('sb-admin-session', JSON.stringify({ name: 'QA', token: 'staff' }));
}, id);
await context.route('**/*', async (route) => {
  const req = route.request(),
    url = new URL(req.url()),
    path = url.pathname;
  if (url.hostname !== 'localhost') return route.abort();
  if (!path.startsWith('/api/v1/')) {
    const name = /^\/[\w.-]+\.(js|css)$/.test(path) ? path : '/index.html';
    const body = await readFile('dist/frontend/browser' + name);
    return route.fulfill({
      body,
      contentType: name.endsWith('js') ? 'application/javascript' : name.endsWith('css') ? 'text/css' : 'text/html',
    });
  }
  const endpoint = path.slice('/api/v1/'.length);
  const json = (data, status = 200) => route.fulfill({ json: data, status });
  const fail = (code, status = 409) => json({ error: { code } }, status);
  const body = req.postDataJSON();
  const key = req.headers()['x-idempotency-key'];
  if (req.method() === 'POST' && !/^[\da-f-]{36}$/i.test(key ?? '')) errors.push('Missing key');
  if (endpoint.startsWith('orders/') && req.headers().authorization !== 'Bearer owner')
    errors.push('Missing order token');
  if (endpoint.startsWith('admin/') && req.headers().authorization !== 'Bearer staff')
    errors.push('Missing staff token');
  if (endpoint === 'baths') return json(empty);
  if (endpoint === 'orders/' + id) return json(order);
  if (endpoint === 'orders/' + id + '/reissue-ticket') {
    reissues.push({ key, body });
    if (replayKey === key) return json({ ...order, ticket_url: '/api/v1/tickets/stale' });
    if (body.version !== order.version) return fail('version_conflict');
    order.version++;
    order.ticket_url = '/api/v1/tickets/new' + order.version;
    if (startLost) {
      replayKey = key;
      return route.abort();
    }
    return json(order);
  }
  if (endpoint.startsWith('tickets/')) return path === order.ticket_url ? json(ticket) : fail('not_found', 404);
  if (endpoint === 'admin/me') return json({ employee: { id: 'qa', active: true, role, display_name: 'QA' } });
  if (endpoint === 'admin/baths') return json({ items: [{ id: 1, name: 'Баня', active: true }] });
  if (endpoint === 'admin/baths/1/departments')
    return json({ items: [{ ...scope, id: 'a', mode: 'session', name: 'Зал', active: true }] });
  if (endpoint === 'admin/operations') return json({ items: [{ bath_id: 1, inside_guests: inside ? 2 : 0 }] });
  if (endpoint === 'admin/reports/daily')
    return json({ date: starts_at.slice(0, 10), totals: { test_paid_kopecks: 50000 }, departments: [] });
  if (endpoint === 'admin/reports/orders')
    return json({
      items: [
        {
          ...scope,
          order_id: id,
          starts_at,
          ends_at,
          status: 'confirmed',
          attendance,
          quoted_kopecks: 50000,
          test_paid_kopecks: 50000,
        },
        {
          ...scope,
          order_id: 'held',
          starts_at,
          ends_at,
          status: 'held',
          quoted_kopecks: 50000,
          test_paid_kopecks: 0,
        },
      ],
    });
  if (endpoint === 'admin/visits') return json({ items: inside ? [{ ...row, visit_revision: revisionNow }] : [] });
  if (endpoint === 'admin/tickets/lookup') {
    assert.deepEqual(body, { order_id: '10000001', ...scope });
    return json({ order_id: id, order_number: '10000001', starts_at, ends_at, attendance });
  }
  if (endpoint === 'admin/tickets/verify') {
    assert.ok(body.code === input || body.code === qr);
    return json({ ...ticket, seat_index: 1, admission_state: inside ? 'inside' : 'available' });
  }
  if (endpoint === 'admin/tickets/visit') {
    actions.push(body);
    inside = body.action === 'enter';
    return json({ ...row, overtime_kopecks: inside ? 0 : 1000 });
  }
  if (endpoint === 'admin/orders/' + id + '/visit-correction') {
    corrections.push({ key, body });
    if (!changed) {
      changed = true;
      revisionNow = '22222222-2222-4333-8444-555555555555';
      return fail('visit_changed');
    }
    inside = false;
    return json({ state: 'entry_cancelled', order_id: id, seat_index: 1 });
  }
  errors.push('Unexpected request');
  return fail('not_found', 404);
});
const page = await context.newPage();
const see = (text) => page.getByText(text).first().waitFor();
const button = (name) => page.getByRole('button', { name, exact: true }).click();
const width = async () =>
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Page overflow');
const revoke = 'Отозвать старый билет и получить новый';
const confirm = 'Подтвердить перевыпуск';
const journal = '/admin/visits?bath_id=1&department_id=a';
try {
  await page.goto('/');
  await page.getByText('Мои заказы в этом браузере').click();
  await page.getByRole('link', { name: id }).click();
  await button('Открыть билет');
  await see('012345 6789AB CDEFGH JKMNPQ');
  await button('Далее');
  await see('2 из 2');
  assert.equal(await page.locator('.manual-code').count(), 0);
  await width();
  assert.equal(reissues.length, 0);
  const old = page;
  const owner = await context.newPage();
  await owner.goto('/my-orders/' + id);
  await owner.getByRole('button', { name: revoke }).click();
  await page.getByText('Управление билетом').click();
  await button(revoke);
  await see('Прежняя ссылка');
  await width();
  await button(confirm);
  await page.waitForURL('**/ticket/new8');
  await see('Код для ручного ввода');
  assert.ok(
    (await page.getByRole('link', { name: 'Скачать PDF' }).getAttribute('href')).endsWith('/tickets/new8/pdf'),
  );
  await owner.getByRole('button', { name: confirm }).click();
  await owner.getByText(/Заказ изменился/).waitFor();
  assert.equal(reissues.length, 2);
  assert.deepEqual(
    reissues.map((r) => r.body),
    [{ version: 7 }, { version: 7 }],
  );
  startLost = true;
  await owner.getByRole('button', { name: revoke }).click();
  await owner.getByRole('button', { name: confirm }).click();
  await owner.getByRole('button', { name: 'Повторить запрос перевыпуска' }).click();
  await owner.waitForURL('**/ticket/new9');
  assert.deepEqual(reissues[2], reissues[3]);
  assert.notEqual(reissues[1].key, reissues[2].key);
  await old.getByText('Билет не найден').waitFor();
  await owner.close();
  console.log('Reopening, group codes, version conflict, lost response, replay and old tab passed');

  await page.goto(journal);
  await page.getByLabel('Номер заказа').fill('10000001');
  await button('Найти билет');
  await see('Не пришли — 1');
  assert.equal(await page.getByRole('button', { name: 'Вход', exact: true }).count(), 0);
  await button('Ввести код билета');
  const code = page.getByLabel('Код с билета');
  await code.fill(input);
  await button('Проверить');
  await see('Вход разрешён');
  await button('Вход');
  await see('Вход зарегистрирован');
  assert.equal(await code.inputValue(), '');
  assert.equal(await page.getByText('Отменить ошибочный вход').count(), 0);
  await code.fill(qr);
  await button('Проверить');
  await see('Гости внутри');
  assert.equal(await page.getByRole('button', { name: 'Вход', exact: true }).count(), 0);
  await button('Выход');
  await see('Итоговая доплата 10');
  assert.deepEqual(actions, [
    { ...scope, code: input, action: 'enter' },
    { ...scope, code: qr, action: 'exit' },
  ]);
  await width();
  console.log('Controller search, manual family entrance and QR exit passed');

  role = 'admin';
  inside = true;
  await page.goto(journal);
  await button('Отменить ошибочный вход');
  const reason = page.getByLabel(/Причина исправления/);
  await reason.fill('  Ошибка  ');
  await button('Подтвердить исправление');
  await see('Отметка уже изменена');
  assert.equal(await reason.inputValue(), '  Ошибка  ');
  assert.equal(corrections.length, 1);
  await button('Отменить ошибочный вход');
  await button('Подтвердить исправление');
  await see('Ошибочный вход отменён');
  assert.deepEqual(
    corrections.map((x) => x.body.visit_revision),
    [revision, revisionNow],
  );
  assert.notEqual(corrections[0].key, corrections[1].key);
  await page.goto('/admin/reports');
  await button('Показать');
  await see('Не пришли — 1');
  await see('Нет данных о проходах');
  await width();
  assert.deepEqual(errors, []);
  console.log('Correction, explicit reconfirmation and attendance passed');
} finally {
  await browser.close();
}
