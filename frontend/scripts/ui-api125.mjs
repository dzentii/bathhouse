// Run from frontend after npm run build. All traffic and both sharing APIs are intercepted.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import jsQR from 'jsqr';

const browser = await chromium.launch({ channel: process.env.QA_BROWSER || 'chrome', headless: true });
const context = await browser.newContext({ baseURL: 'http://localhost', viewport: { width: 360, height: 800 } });
context.setDefaultTimeout(6000);
const errors = [];
const id = '11111111-2222-4333-a444-555555555555';
const time = (min) => new Date(Date.now() + min * 60000).toISOString();
const guestKey = (n) => 'guest.' + n + '.' + 'x'.repeat(64);
const manual = '0123456789ABCDEFGHJKMNPQ';
const qr = 'BAN3.' + id + '.2.1.' + 'a'.repeat(64);
const visit = {
  bath_id: 1,
  bath_name: 'Баня',
  bath_address: 'Улица Мира, 1',
  department_id: 'a',
  department_name: 'Зал',
  mode: 'session',
  starts_at: time(10),
  ends_at: time(80),
  resources: [{ label: '21' }, { label: '32' }, { label: '33' }],
  guests: [
    { category: 'adult', count: 2 },
    { age: 9, count: 1 },
  ],
  lines: [],
  amount_kopecks: 50000,
  admission_groups: [
    { guardian_seat: 1, seat_indices: [1], guests: 1 },
    { guardian_seat: 2, seat_indices: [2, 3], guests: 2, minor_ages: [9] },
  ],
};
const ticket = {
  order_id: id,
  paid_at: time(-10),
  visit,
  seat_passes: [
    { seat_index: 1, label: '21', verification_code: 'test-one' },
    { seat_index: 2, label: '32', verification_code: qr, manual_code: manual },
  ],
};
const order = {
  id,
  booking_source: 'web',
  version: 7,
  status: 'confirmed',
  quote: visit,
  selection: visit,
  buyer: { name: 'Покупатель' },
  amount_kopecks: 50000,
  server_time: time(0),
  created_at: time(-20),
  confirmed_at: time(-10),
  ticket_url: '/api/v1/tickets/owner-ticket',
};
const guest = {
  bath_name: visit.bath_name,
  bath_address: visit.bath_address,
  department_name: visit.department_name,
  starts_at: visit.starts_at,
  ends_at: visit.ends_at,
  entry_opens_at: time(-5),
  seat_index: 2,
  guests: 2,
  labels: ['32', '33'],
  inside: false,
  test_mode: true,
  warning: 'Тестовый пропуск',
  verification_code: qr,
  manual_code: manual,
};
const shift = {
  id: '22222222-2222-4333-a444-555555555555',
  actor_id: 'cashier',
  actor_name: 'Кассир',
  bath_id: 1,
  version: 4,
  count: 4,
  opened_at: time(-1500),
  open_since_previous_day: true,
  closed_at: null,
  closed_by: null,
  actual_kopecks: null,
  difference_kopecks: null,
  comment: '',
  test_mode: true,
  cash_ticket_kopecks: 55000,
  card_ticket_kopecks: 20000,
  cash_overtime_kopecks: 0,
  card_overtime_kopecks: 755,
  cash_refund_kopecks: 5000,
  card_refund_kopecks: 0,
  cash_kopecks: 50000,
  card_kopecks: 20755,
  opening_kopecks: 3500,
  expected_kopecks: 53500,
};
const sales = [
  ['ticket', 'cash', 55000],
  ['ticket', 'card', 20000],
  ['overtime', 'card', 755],
  ['refund', 'cash', -5000],
].map(([kind, test_tender, amount_kopecks]) => ({
  kind,
  test_tender,
  amount_kopecks,
  confirmed_at: time(-15),
  order_id: id,
  department_id: 'a',
}));
let issueStatus = 200,
  guestStatus = 200,
  reads = 0,
  orders = 0,
  tickets = 0;
const indices = [],
  closes = [],
  filters = [];
context.on('page', (p) => p.on('pageerror', (e) => errors.push(e.name)));
await context.addInitScript((id) => {
  if (location.hostname !== 'localhost') return;
  localStorage.setItem('sb-order-access', JSON.stringify({ [id]: 'owner' }));
  sessionStorage.setItem('sb-admin-session', JSON.stringify({ name: 'QA', token: 'staff' }));
  Object.defineProperty(navigator, 'share', {
    value: async (data) => {
      window.sharePayload = data;
    },
  });
  Object.defineProperty(navigator, 'clipboard', {
    value: {
      writeText: async (text) => {
        window.copied = text;
      },
    },
  });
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
  const endpoint = path.slice('/api/v1/'.length),
    auth = req.headers().authorization;
  const json = (data, status = 200) => route.fulfill({ json: data, status });
  const fail = (code, status = 409) => json({ error: { code } }, status);
  if (url.href.includes('guest.') || url.href.includes('owner-ticket#')) errors.push('Secret in request URL');
  if (endpoint.startsWith('orders/') && auth !== 'Bearer owner') errors.push('Order authentication');
  if (endpoint.startsWith('admin/') && auth !== 'Bearer staff') errors.push('Staff authentication');
  if (endpoint === 'baths') return json({ items: [] });
  if (endpoint === 'orders/' + id) {
    orders++;
    return json(order);
  }
  if (endpoint === 'tickets/owner-ticket') {
    tickets++;
    return json(ticket);
  }
  if (endpoint.startsWith('orders/' + id + '/guest-passes/')) {
    const index = Number(endpoint.split('/').pop());
    indices.push(index);
    return issueStatus === 200
      ? json({ guest_token: guestKey(index) })
      : fail('guest_pass_unavailable', issueStatus);
  }
  if (endpoint === 'guest-pass') {
    reads++;
    const first = auth === 'Bearer ' + guestKey(1);
    if (
      (!first && auth !== 'Bearer ' + guestKey(2)) ||
      url.search ||
      req.headers().cookie ||
      !req.headers()['ngsw-bypass']
    )
      errors.push('Guest authentication');
    if (first)
      return ticket.returned_seats?.includes(1)
        ? fail('not_found', 404)
        : json({
            ...guest,
            seat_index: 1,
            guests: 1,
            labels: ['21'],
            verification_code: 'test-one',
            manual_code: 'A'.repeat(24),
          });
    if (guestStatus === 0) return route.abort();
    return guestStatus === 200 ? json(guest) : fail('not_found', 404);
  }
  if (endpoint === 'admin/me')
    return json({ employee: { id: 'cashier', role: 'cashier', active: true, display_name: 'Кассир' } });
  if (endpoint === 'admin/baths') return json({ items: [{ id: 1, name: 'Баня', active: true }] });
  if (endpoint === 'admin/baths/1/departments')
    return json({ items: [{ id: 'a', name: 'Зал', mode: 'info', active: true, sync_status: 'ready' }] });
  if (endpoint === 'admin/cashier/holds') return json({ items: [], limit: 100 });
  if (endpoint === 'admin/cashier/shifts') {
    const params = Object.fromEntries(url.searchParams);
    filters.push(params);
    const show =
      params.status === 'discrepancy'
        ? !!shift.difference_kopecks
        : params.status === 'overnight'
          ? shift.open_since_previous_day
          : true;
    return json({ items: show ? [shift] : [], limit: Number(params.limit), offset: Number(params.offset) });
  }
  if (endpoint === 'admin/cashier/shifts/' + shift.id) return json(shift);
  if (endpoint === 'admin/cashier/shifts/' + shift.id + '/sales') return json({ items: sales, limit: 100 });
  if (endpoint === 'admin/walkins/a')
    return json({
      active: true,
      occupied: 1,
      available: 4,
      policy: { version: 1, enabled: true, unit_kopecks: 6500, duration_minutes: 60 },
    });
  if (endpoint === 'admin/walkins/a/sales') {
    const data = req.postDataJSON();
    if (data.shift_id !== shift.id || data.expected_amount_kopecks !== 6500 || data.test_tender !== 'cash')
      errors.push('Wrong cash sale');
    Object.assign(shift, {
      version: 5,
      count: 5,
      expected_kopecks: 60000,
      cash_kopecks: 56500,
      cash_ticket_kopecks: 61500,
    });
    sales.push({ ...sales[0], amount_kopecks: 6500 });
    return json({
      ...order,
      id: 'sale',
      quote: { ...visit, mode: 'info' },
      amount_kopecks: 6500,
      booking_source: 'cashier',
      shift_id: shift.id,
    });
  }
  if (endpoint === 'admin/cashier/shifts/' + shift.id + '/close') {
    const data = req.postDataJSON();
    closes.push({ data, key: req.headers()['x-idempotency-key'] });
    if (data.version !== shift.version) return fail('version_conflict');
    Object.assign(shift, {
      version: 6,
      closed_at: time(0),
      open_since_previous_day: false,
      actual_kopecks: data.actual_kopecks,
      difference_kopecks: data.actual_kopecks - shift.expected_kopecks,
      comment: data.comment,
    });
    return json(shift);
  }
  errors.push('Unexpected request');
  return fail('not_found', 404);
});
const button = (p, name) =>
  p
    .getByRole('button', { name, exact: typeof name === 'string' })
    .first()
    .click();
const see = (p, text) => p.getByText(text).first().waitFor();
const width = async (p) =>
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Viewport overflow');
try {
  const buyer = await context.newPage();
  await buyer.goto('/ticket/owner-ticket');
  await see(buyer, 'Гостей по ссылке — 1');
  assert.deepEqual(indices, []);
  await button(buyer, 'Передать пропуск');
  await see(buyer, 'Повторная отправка');
  await button(buyer, 'Скопировать ссылку');
  const firstLink = await buyer.evaluate(() => window.copied);
  assert.ok(firstLink === 'http://localhost/guest-pass#' + guestKey(1));
  await button(buyer, 'Далее');
  await see(buyer, 'Гостей по ссылке — 2');
  assert.equal(await buyer.getByRole('button', { name: 'Поделиться' }).count(), 0);
  await button(buyer, 'Передать пропуск');
  await button(buyer, 'Поделиться');
  await button(buyer, 'Скопировать ссылку');
  const link = await buyer.evaluate(() => window.copied);
  assert.ok(link === 'http://localhost/guest-pass#' + guestKey(2));
  assert.ok(
    await buyer.evaluate(() => JSON.stringify(window.sharePayload) === JSON.stringify({ url: window.copied })),
  );
  assert.deepEqual(indices, [1, 2]);
  await width(buyer);
  const recipient = await context.newPage();
  await context.addCookies([{ name: 'admin', value: 'ignored', url: 'http://localhost' }]);
  await recipient.goto(link);
  await see(recipient, '012345 6789AB CDEFGH JKMNPQ');
  assert.ok(recipient.url() === 'http://localhost/guest-pass');
  const rendered = await recipient.locator('body').innerText();
  assert.ok(rendered.includes('32, 33') && !rendered.includes('Покупатель') && !rendered.includes(id));
  assert.equal(await recipient.locator('a').count(), 0);
  assert.ok(
    await recipient.evaluate(
      () =>
        !JSON.stringify([localStorage, sessionStorage, history.state]).includes('guest.') &&
        localStorage.getItem('sb-order-access').includes('owner') &&
        sessionStorage.getItem('sb-admin-session').includes('staff'),
    ),
  );
  const pixels = await recipient.locator('img').evaluate(async (img) => {
    await img.decode();
    const c = document.createElement('canvas'),
      ctx = c.getContext('2d');
    c.width = c.height = img.naturalWidth;
    ctx.drawImage(img, 0, 0);
    return { size: c.width, data: Array.from(ctx.getImageData(0, 0, c.width, c.height).data) };
  });
  assert.ok(jsQR(new Uint8ClampedArray(pixels.data), pixels.size, pixels.size)?.data === qr);
  await width(recipient);
  await recipient.reload();
  await see(recipient, 'Откройте исходную ссылку');
  assert.equal(reads, 1);
  await recipient.goto(link);
  await see(recipient, 'Покажите QR-код на входе');
  const firstGuest = await context.newPage();
  await firstGuest.goto(firstLink);
  await see(firstGuest, 'AAAAAA AAAAAA AAAAAA AAAAAA');
  assert.equal(await firstGuest.getByText('32, 33').count(), 0);
  ticket.returned_seats = [1];
  await button(firstGuest, 'Обновить пропуск');
  await see(firstGuest, 'Пропуск недоступен');
  assert.equal(await firstGuest.locator('img,.manual-code').count(), 0);
  await Promise.all([
    recipient.waitForResponse((response) => response.url().endsWith('/api/v1/guest-pass') && response.ok()),
    button(recipient, 'Обновить пропуск'),
  ]);
  await see(recipient, '32, 33');
  guestStatus = 0;
  await button(recipient, 'Обновить пропуск');
  await see(recipient, 'Проверьте соединение');
  guestStatus = 200;
  guest.inside = true;
  guest.ends_at = time(-1);
  await button(recipient, 'Повторить запрос');
  await see(recipient, 'на выходе');
  assert.equal(await recipient.locator('img').count(), 1);
  guestStatus = 404;
  await button(recipient, 'Обновить пропуск');
  await see(recipient, 'Пропуск недоступен');
  assert.equal(await recipient.locator('img,.manual-code').count(), 0);
  console.log('Isolated guest link, original QR, refresh, network error and revocation passed');

  await buyer.reload();
  await see(buyer, 'Гостей по ссылке — 2');
  const before = [orders, tickets];
  issueStatus = 409;
  await button(buyer, 'Передать пропуск');
  await see(buyer, 'Этот пропуск уже нельзя передать');
  await see(buyer, 'Гостей по ссылке — 2');
  assert.deepEqual(
    [orders, tickets],
    before.map((v) => v + 1),
  );
  issueStatus = 404;
  await button(buyer, 'Передать пропуск');
  await see(buyer, 'Заказ недоступен');
  issueStatus = 200;
  delete ticket.returned_seats;
  delete ticket.seat_passes;
  ticket.verification_code = qr;
  delete visit.admission_groups;
  visit.resources = [{ label: 'Сауна' }];
  visit.mode = 'sauna';
  await buyer.reload();
  await see(buyer, 'Гостей по ссылке — 3');
  await button(buyer, 'Передать пропуск');
  await see(buyer, 'Повторная отправка');
  visit.mode = 'session';
  visit.guests = [{ category: 'adult', count: 1 }];
  await buyer.reload();
  await see(buyer, 'Гостей по ссылке — 1');
  await button(buyer, 'Передать пропуск');
  await see(buyer, 'Повторная отправка');
  assert.deepEqual(indices, [1, 2, 2, 2, 0, 0]);
  console.log('Original indices, conflicts and whole sauna pass passed');

  const register = await context.newPage();
  const archive = await context.newPage();
  archive.on('dialog', (dialog) => dialog.accept());
  await register.goto('/admin/cashier');
  await see(register, 'Смена открыта с предыдущей даты');
  assert.equal(filters.at(-1).status, 'open');
  await archive.goto('/admin/shifts?bath_id=1');
  const filter = archive.getByLabel('Состояние');
  await filter.selectOption('overnight');
  await see(archive, 'Смена открыта с предыдущей даты');
  assert.deepEqual(filters.at(-1), { bath_id: '1', status: 'overnight', limit: '20', offset: '0' });
  await button(archive, /Баня · Кассир/);
  await see(archive, 'Итоги совпадают с реестром');
  await see(archive, 'В кассе ожидается 535,00');
  const actual = archive.getByLabel('Фактические наличные');
  await actual.fill('535');
  await button(register, /Продать сейчас/);
  await see(register, 'Подтверждён · sale');
  await button(archive, 'Закрыть смену');
  await see(archive, 'Пересчитайте наличные');
  await see(archive, 'В кассе ожидается 600,00');
  await see(archive, 'Было 550,00');
  assert.equal(await actual.inputValue(), '');
  assert.equal(closes.length, 1);
  await actual.fill('599.95');
  assert.equal(await archive.getByRole('button', { name: 'Закрыть смену' }).isDisabled(), true);
  await archive.getByLabel('Комментарий при расхождении').fill('Сверено');
  await button(archive, 'Закрыть смену');
  await see(archive, 'Смена закрыта. Недостача −0,05');
  assert.deepEqual(
    closes.map((c) => c.data.version),
    [4, 5],
  );
  assert.ok(closes[0].key && closes[0].key !== closes[1].key);
  await filter.selectOption('discrepancy');
  await see(archive, 'Недостача −0,05 ₽ · Сверено');
  assert.deepEqual(filters.at(-1), { bath_id: '1', status: 'discrepancy', limit: '20', offset: '0' });
  await button(archive, /Баня · Кассир/);
  await see(archive, 'Итоги совпадают с реестром');
  await see(archive, 'По факту 599,95');
  await width(archive);
  assert.deepEqual(errors, []);
  console.log('Overnight shift, two-tab sale conflict, counted cash, discrepancy and archive passed');
} finally {
  await browser.close();
}
