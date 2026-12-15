// Run from frontend after npm run build. All requests are intercepted locally.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const browser = await chromium.launch({ channel: process.env.QA_BROWSER || 'chrome', headless: true });
const context = await browser.newContext({ baseURL: 'http://localhost', viewport: { width: 390, height: 900 } });
const errors = [];
const id = '00000000-0000-4000-8000-000000000001';
const paymentId = (n) => '00000000-0000-4000-9000-' + String(n).padStart(12, '0');
const claimSecret = 'ab'.repeat(32);
const priceHash = 'cd'.repeat(32);
const time = (min) => new Date(Date.now() + min * 60000).toISOString();
const starts_at = time(90),
  ends_at = time(150);
const resources = [{ id: 'room', label: 'Сауна' }];
const quote = {
  bath_id: 1,
  bath_name: 'Баня',
  department_id: 'a',
  department_name: 'Сауна',
  mode: 'sauna',
  starts_at,
  ends_at,
  resources,
  guests: [{ category: 'adult', count: 1 }],
  lines: [],
  amount_kopecks: 10001,
  deposit_kopecks: 5001,
  price_hash: priceHash,
  currency: 'RUB',
};
const order = {
  id,
  status: 'held',
  booking_source: 'web',
  selection: { starts_at, ends_at },
  buyer: { name: 'Тест' },
  created_at: time(-1),
  server_time: time(0),
  expires_at: time(9),
  held_at: time(-1),
  quote,
  amount_kopecks: 10001,
};
const attempts = [],
  posts = [];
let offline = false,
  delay = true;
const bank = 'https://example.test/checkout';
const active = () => attempts[0];
const reconciled = {
  state: 'matched',
  refund_kopecks: 5001,
  refund_target_kopecks: 5001,
  bank_refunded_kopecks: 5001,
};
const sums = { amount_kopecks: 10001, balances_kopecks: 5000, deposits_kopecks: 5001, count: 2 };
const dep = {
  id: 'a',
  mode: 'session',
  bath_id: 1,
  active: true,
  name: 'Зал',
  description: 'Зал',
  sync_status: 'ready',
  version: 3,
};
const policy = {
  version: 5,
  child_from_age: 3,
  full_from_age: 8,
  max_minors_per_adult: 2,
  age_schedule: [],
  online_sales_enabled: true,
  max_guests: 10,
  overtime_minutes: 30,
  overtime_kopecks: 0,
};
const tariffs = {
  rules: [{
    id: 'base',
    valid_from: '2020-01-01',
    valid_until: '2100-01-01',
    day_types: ['weekday', 'weekend', 'holiday'],
    start_minute: 0,
    end_minute: 1440,
    duration_minutes: 60,
    adult_kopecks: 10000,
    child_kopecks: 5000,
    hourly_kopecks: 0,
    extra_hourly_kopecks: 0,
  }],
};
let patch, preview;
function familyResources() {
  return ['20', '3', '12'].map((label) => ({ id: label, label, state: 'free' }));
}
let selection;
const reports = {
  baths: { items: [] },
  'baths/1': { id: 1, name: 'Баня', address: 'Адрес' },
  'departments/a': dep,
  'departments/a/booking-config': { ...policy, mode: 'session', schedule: { week: {} }, tariffs },
  'departments/a/resources': { resources: familyResources() },
  'departments/a/availability': {
    items: [{ starts_at, ends_at, resources: familyResources(), remaining_guests: 4 }],
  },
  'admin/reports/sales': {
    from: time(-100),
    until: time(80),
    ...sums,
    items: [{ ...sums, bath_id: 1, department_id: 'a', method: 'web' }],
  },
  'admin/baths/1/departments': { items: [dep] },
  'admin/departments/a': dep,
  'admin/departments/a/info': dep,
  'admin/departments/a/booking-policy': policy,
  'admin/departments/a/resources': { resources: [{ id: 'one', label: '1', active: true }] },
  'admin/departments/a/readiness': { issues: [], ready: true },
  'admin/tariffs/a': { tariffs },
  'admin/departments/a/tariff-preview': {
    required_seats: 2,
    selection_compatible: false,
    proposed_age_policy: policy,
  },
  'admin/me': {
    session_id: 'qa',
    employee: { id: 'qa', active: true, role: 'accountant', display_name: 'Бухгалтер' },
  },
  'admin/baths': { items: [{ id: 1, name: 'Баня', active: true }] },
  'admin/reports/daily': { date: time(0).slice(0, 10), totals: { test_paid_kopecks: 0 }, departments: [] },
  'admin/reports/refunds': {
    count: 1,
    refund_kopecks: 5001,
    withheld_kopecks: 0,
    items: [
      {
        created_at: time(-20),
        order_id: id,
        bath_id: 1,
        department_id: 'a',
        actor_id: 'qa',
        method: 'web',
        seat_indices: [1],
        reason: 'staff_error',
        comment: 'Проверено',
        refund_kopecks: 5001,
        withheld_kopecks: 0,
        reconciliation: reconciled,
      },
    ],
  },
  'admin/reports/acquiring': {
    items: [
      {
        order_id: id,
        payment_id: 'p',
        provider: 'alfa_test',
        amount_kopecks: 10001,
        created_at: time(-10),
        next_check_at: time(1),
        last_result: 'test',
        issue: 'missing_link',
      },
    ],
  },
};
const family = {
  order_id: 'family',
  status: 'confirmed',
  paid_at: time(0),
  visit: {
    ...quote,
    department_name: 'Зал',
    mode: 'session',
    resources: ['20', '3', '12'].map((label) => ({ label })),
    guests: [
      { category: 'adult', count: 2 },
      { age: 7, count: 1 },
      { age: 12, count: 1 },
    ],
    admission_groups: [
      { guardian_seat: 1, seat_indices: [1, 3], guests: 3, minor_ages: [7, 12] },
      { guardian_seat: 2, seat_indices: [2], guests: 1 },
    ],
  },
  seat_passes: [1, 2].map((n) => ({ seat_index: n, verification_code: 'test-' + n })),
};

context.on('page', (p) => p.on('pageerror', (e) => errors.push(e.message)));
context.setDefaultTimeout(7500);
await context.addInitScript((orderId) => {
  if (location.hostname !== 'localhost') return;
  if (!location.hash) localStorage.setItem('sb-order-access', JSON.stringify({ [orderId]: 'guest' }));
  sessionStorage.setItem('sb-admin-session', JSON.stringify({ name: 'QA', token: 'staff' }));
}, id);
await context.route('**/*', async (route) => {
  const request = route.request(),
    url = new URL(request.url());
  const path = url.pathname;
  if (url.hostname !== 'localhost') return route.abort();
  if (!path.startsWith('/api/v1/')) {
    const name = /^\/[\w.-]+\.(js|css)$/.test(path) ? path : '/index.html';
    const body = await readFile('dist/frontend/browser' + name);
    return route.fulfill({
      body,
      contentType: name.endsWith('js') ? 'application/javascript' : name.endsWith('css') ? 'text/css' : 'text/html',
    });
  }
  const key = path.slice('/api/v1/'.length);
  const json = (data) => route.fulfill({ json: data });
  if (key === 'orders/' + id + '/claim') {
    assert.deepEqual(request.postDataJSON(), { secret: claimSecret });
    return json({ order_token: 'guest' });
  }
  if (key.startsWith('orders/') && request.headers().authorization !== 'Bearer guest')
    errors.push('Missing order token');
  if (key === 'orders/' + id) return json(order);
  if (key === 'orders/' + id + '/payments') {
    if (request.method() === 'GET') return json({ provider: 'alfa_emulator', items: attempts });
    const body = request.postDataJSON();
    posts.push({ body, key: request.headers()['x-idempotency-key'] });
    attempts.unshift({
      id: paymentId(posts.length),
      part: body.part,
      provider: 'alfa_emulator',
      status: 'pending',
      outcome: 'unknown',
    });
    return json(active());
  }
  if (key.startsWith('orders/' + id + '/payments/')) {
    if (offline) return route.abort();
    const a = attempts.find((a) => key.endsWith('/' + a.id));
    return json({ ...a, payment_url: delay ? undefined : bank });
  }
  if (key === 'quotes') {
    selection = request.postDataJSON();
    return json(family.visit);
  }
  if (key === 'tickets/family') return json(family);
  if (key === 'admin/departments/a/booking-policy' && request.method() === 'PATCH') patch = request.postDataJSON();
  if (key === 'admin/departments/a/tariff-preview') preview = request.postDataJSON();
  if (Object.hasOwn(reports, key)) return json(reports[key]);
  errors.push(key);
  return route.fulfill({ status: 404 });
});

const page = await context.newPage();
const see = (text) => page.getByText(text, { exact: false }).first().waitFor();
const button = (name) => page.getByRole('button', { name }).first().click();
const checkWidth = async () => {
  assert.ok(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
    'Viewport overflow on ' + page.url(),
  );
};
try {
  await page.goto('/payment/' + id + '#claim=' + claimSecret);
  await button('Открыть заказ');
  assert.equal(new URL(page.url()).hash, '');
  await see('Аванс 50%');
  assert.equal(await page.locator('[name=outcome]').count(), 0);
  await page.getByText('Аванс 50%').click();
  const firstCheck = page.waitForResponse((r) => r.url().endsWith('/payments/' + paymentId(1)));
  await button(/Оплатить 50,01/);
  await see('Проверяем оплату');
  await firstCheck;
  assert.equal(posts.length, 1);
  delay = false;
  await see('Перейти к оплате в банке');
  await page.reload();
  await see('Перейти к оплате в банке');
  assert.equal(await page.getByText('Перейти к оплате в банке').getAttribute('href'), bank);
  await checkWidth();
  offline = true;
  await button('Проверить ещё раз');
  await see('Не удалось связаться');
  offline = false;
  active().status = 'accepted';
  Object.assign(order, {
    status: 'confirmed',
    payment: { status: 'partially_paid', paid_kopecks: 5001 },
    deposit_paid_kopecks: 5001,
    balance_due_kopecks: 5000,
    expires_at: time(-1),
  });
  await button('Проверить ещё раз');
  await see('Сауна забронирована');
  assert.equal(await page.getByText('Открыть билет').count(), 0);
  await page.getByText(/Доплатить 50/).click();
  const second = await context.newPage();
  await second.goto('/payment/' + id);
  await second.getByRole('button', { name: /Оплатить 50/ }).waitFor();
  await Promise.all([button(/Оплатить 50/), second.getByRole('button', { name: /Оплатить 50/ }).click()]);
  await see('Перейти к оплате в банке');
  await second.getByText('Перейти к оплате в банке').waitFor();
  assert.equal(posts.length, 2);
  await second.close();
  active().status = 'declined';
  await page.reload();
  await see('Аванс сохранён');
  await page.getByText(/Доплатить 50/).click();
  await button(/Оплатить 50/);
  await see('Перейти к оплате в банке');
  active().status = 'accepted';
  Object.assign(order, {
    payment: { status: 'accepted', paid_kopecks: 10001 },
    balance_due_kopecks: 0,
    balance_paid_at: time(0),
    ticket_url: '/ticket/paid',
  });
  await page.reload();
  await see('Открыть билет');
  assert.deepEqual(
    posts.map((p) => p.body),
    [5001, 5000, 5000].map((amount_kopecks, i) => ({
      amount_kopecks,
      currency: 'RUB',
      price_hash: priceHash,
      part: i ? 'balance' : 'deposit',
    })),
  );
  assert.equal(new Set(posts.map((p) => p.key)).size, 3);
  console.log('Deposit, recovery, offline check, two tabs, balance refusal and retry passed');
  await page.evaluate(
    ({ starts_at, ends_at }) => {
      sessionStorage.setItem(
        'sb-checkout-v2',
        JSON.stringify({
          selection: {
            kind: 'session',
            banyaId: '1',
            departmentId: 'a',
            date: starts_at.slice(0, 10),
            start: '11:00',
            end: '12:00',
            sessionId: starts_at + '|' + ends_at,
            seats: ['3', '12', '20'],
          },
          guests: { adults: 2, children: [7, 12] },
          buyer: { name: '', phone: '' },
        }),
      );
    },
    { starts_at, ends_at },
  );
  await page.goto('/order');
  await see('Детский тариф без места');
  await page.getByText('Выбрать сопровождающих вручную').click();
  const guardians = page.locator('app-guardians select');
  await guardians.first().selectOption({ index: 1 });
  await guardians.last().selectOption({ index: 0 });
  await page.locator('app-group-summary p').first().waitFor();
  assert.deepEqual(selection.guardian_seats, [2, 1]);
  await button(/Добавить ребёнка/);
  await see('Доступно гостей с детьми');
  assert.equal(await page.getByRole('button', { name: /Перейти к оплате/ }).isDisabled(), true);
  await checkWidth();
  console.log('Seat mapping, guardian choice and capacity passed');
  await page.goto('/ticket/family');
  await see('Места 20, 12');
  await see('1 из 2');
  await button('Далее');
  await see('Места 3 · Гостей 1');
  await checkWidth();
  console.log('Family ticket passed');
  await page.goto('/admin/reports');
  await see('Текущая сводка');
  await page.getByText('Реестр возвратов').click();
  await button('Показать возвраты');
  await see('Суммы совпадают');
  await see('Ошибка сотрудника');
  assert.equal(await page.getByText('Открыть заказ').count(), 0);
  await page.getByText('Проблемы эквайринга').click();
  await button('Обновить список');
  await see('Нет ссылки на оплату');
  await checkWidth();
  await button('Сверить');
  await see('В том числе авансы 50,01');
  await see('итог 100,01');
  const from = page.locator('input[type=date]').first();
  const start = new Date((await from.inputValue()) + 'T00:00:00Z');
  start.setUTCDate(start.getUTCDate() - 1);
  await from.fill(start.toISOString().slice(0, 10));
  const period = '**/api/v1/admin/reports/period?*';
  await page.route(period, (route) => {
    const query = new URL(route.request().url()).searchParams;
    return route.fulfill({
      json: { from: query.get('from'), to: query.get('to'), totals: { test_paid_kopecks: 0 }, days: [], departments: [] },
    });
  }, { times: 1 });
  await button('Показать сводку');
  await see('Текущая сводка');
  await page.route(period, (route) => route.fulfill({ status: 413, json: { error: { code: 'report_limit' } } }));
  await button('Показать сводку');
  await see('Сократите период или выберите отделение');
  assert.equal(await page.getByText('Текущая сводка', { exact: false }).count(), 0);
  assert.ok(await page.getByRole('button', { name: 'Сохранить снимок' }).isDisabled());
  console.log('Accountant reports and report size limit passed');
  reports['admin/me'].employee.role = 'manager';
  await page.goto('/admin/departments');
  await button('Добавить дату');
  await page.locator('age-fields').nth(1).locator('input').nth(1).fill('11');
  await page.getByText('Проверить расписание возрастных правил до сохранения').click();
  await page.getByLabel('Возраст детей через запятую').fill('12');
  await button('Предпросмотр');
  await see('Выбор несовместим');
  assert.equal(preview.age_schedule[0].full_from_age, 11);
  assert.deepEqual(preview.tariffs, tariffs);
  assert.equal(preview.selection.guests[1].age, 12);
  assert.equal(patch, undefined);
  await button('Сохранить правила');
  await see('Сохранено.');
  assert.equal(patch.version, 5);
  assert.deepEqual(patch.age_schedule, preview.age_schedule);
  assert.deepEqual(errors, []);
  console.log('Age schedule, preview without a quote and versioned save passed');
} catch (e) {
  console.error(errors, await page.locator('body').innerText());
  throw e;
} finally {
  await browser.close();
}
