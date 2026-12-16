// Run from frontend after npm run build. Chrome uses local assets and a simulated admin API.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const browser = await chromium.launch({ channel: process.env.QA_BROWSER || 'chrome', headless: true });
const context = await browser.newContext({ baseURL: 'http://localhost', viewport: { width: 1300, height: 900 } });
context.setDefaultTimeout(6000);
const url = '/admin/booking-changes';
const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Yekaterinburg' }).format(new Date());
const through = (days) => new Date(Date.parse(date) + (days - 1) * 86400000).toISOString().slice(0, 10);
const coverageQueries = [];
const departments = ['Альфа', 'Бета', 'Сауна', 'Архив', 'Касса'].map((name, i) => ({
  id: 'd' + i,
  name,
  bath_id: 1,
  mode: ['session', 'session', 'sauna', 'session', 'info'][i],
  active: i !== 3,
  sync_status: 'ready',
}));
const order = '11111111-2222-4333-a444-555555555555';
const history = {
  items: [
    {
      id: 'booking-audit:7',
      source: 'booking',
      entity_id: 'd0',
      created_at: new Date().toISOString(),
      action: 'tariff.update',
    },
    {
      id: 'booking-audit:6',
      source: 'booking',
      entity_id: 'd0',
      created_at: new Date().toISOString(),
      action: 'policy.update',
    },
  ],
};
const errors = [],
  previews = [],
  applies = [],
  reads = [];
let role = 'owner',
  version = 1,
  lost = true,
  previewLost = true,
  failNext = '',
  blockApply = false,
  missing = false;
const hash = () => String(version).repeat(64);
const tariffs = (amount) => ({
  rules: [
    {
      id: 'rate',
      valid_from: date,
      valid_until: '2099-12-31',
      day_types: ['weekday', 'weekend', 'holiday'],
      start_minute: 0,
      end_minute: 1440,
      duration_minutes: 60,
      adult_kopecks: amount,
      child_kopecks: 0,
    },
  ],
});
const versions = () => ({ tariff_version: version, policy_version: 1, schedule_version: 1 });
const dept = (id) => departments.find((d) => d.id === id);
const schedule = { week: {}, calendar: {}, exceptions: {} };
context.on('page', (p) => {
  p.on('pageerror', (e) => errors.push(e.message));
  p.on('dialog', (d) => d.accept());
});
await context.addInitScript(() => {
  if (location.hostname !== 'localhost') return;
  sessionStorage.setItem('sb-admin-session', JSON.stringify({ token: 'staff', name: 'QA' }));
});
await context.route('**/*', async (route) => {
  const req = route.request(),
    { hostname, pathname, searchParams } = new URL(req.url());
  if (hostname !== 'localhost') return route.abort();
  if (!pathname.startsWith('/api/v1/')) {
    const file = /^\/[\w.-]+\.(js|css)$/.test(pathname) ? pathname : '/index.html';
    const body = await readFile('dist/frontend/browser' + file);
    return route.fulfill({
      body,
      contentType: file.endsWith('js') ? 'application/javascript' : file.endsWith('css') ? 'text/css' : 'text/html',
    });
  }
  const endpoint = pathname.slice('/api/v1/admin/'.length);
  const json = (data, status = 200) => route.fulfill({ json: data, status });
  const fail = (code) =>
    json({ error: { code, message: 'Проверка API' } }, code === 'not_found' ? 404 : code === 'invalid' ? 400 : 409);
  if (req.headers().authorization !== 'Bearer staff') errors.push('Missing staff token');
  if (req.method() === 'GET') reads.push(endpoint);
  if (endpoint === 'me')
    return json({
      session_id: 's',
      employee: { active: true, id: 'user', role, bath_ids: role === 'owner' ? null : [1] },
    });
  if (endpoint === 'baths')
    return json({
      items: [
        { id: 1, name: 'Баня', active: true },
        { id: 2, name: 'Чужая', active: true },
      ],
    });
  if (endpoint === 'baths/1/departments') return json({ items: departments });
  if (endpoint === 'booking-coverage') {
    const q = Object.fromEntries(searchParams);
    coverageQueries.push(q);
    if (q.bath_id !== '1') errors.push(q);
    const items = departments.slice(0, 3).map((d, i) => ({
      department_id: d.id,
      name: d.name,
      no_upcoming_slots: i === 1,
      last_scheduled_date: i === 1 ? '' : date,
      unpriced_dates: i === 0 ? [date] : [],
    }));
    if (q.limit === '10') {
      for (let i = 3; i < 11; i++) items.push({ ...items[1], department_id: 'p' + i, name: 'Зал ' + i });
    }
    return json({
      from: date,
      through: through(+q.days),
      offset: +q.offset,
      limit: +q.limit,
      items: items.slice(+q.offset, +q.offset + +q.limit),
    });
  }
  if (endpoint.startsWith('schedules/') || endpoint.startsWith('tariffs/'))
    return json({
      ...dept(endpoint.split('/')[1]),
      bath_name: 'Баня',
      ...versions(),
      schedule,
      tariffs: tariffs(version === 2 ? 11250 : 10000),
    });
  if (endpoint.endsWith('/history')) return json(history);
  if (endpoint.endsWith('/readiness')) return json({ ready: true, issues: [] });
  const body = req.postDataJSON(),
    key = req.headers()['x-idempotency-key'];
  if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(key ?? '')) errors.push('Missing UUID');
  if (endpoint === 'booking-changes/preview') {
    previews.push({ key, body });
    if (previewLost) {
      previewLost = false;
      return route.abort();
    }
    if (failNext) {
      const code = failNext;
      failNext = '';
      return fail(code);
    }
    const closed = body.days?.[0].slots?.length === 0;
    const items = body.department_ids.map((id, i) => ({
      ...versions(),
      department_id: id,
      active_orders: i ? 0 : 1,
      conflict_count: closed && !i ? 1 : 0,
      conflicts: closed && !i ? [{ order_id: order, reason: 'Есть бронь' }] : [],
      no_upcoming_slots: false,
      unpriced_dates: missing ? [date] : [],
      ...(body.days
        ? {
            proposed_schedule: {
              ...schedule,
              exceptions: closed ? { [date]: [] } : {},
              calendar: closed ? {} : { [date]: 'weekend' },
            },
          }
        : body.copy
          ? { proposed_policy: { age_schedule: [{ valid_from: '2099-01-01', child_from_age: 4, full_from_age: 10 }] } }
          : { proposed_tariffs: tariffs(body.restore_before ? 10000 : version === 1 ? 11250 : 12656) }),
    }));
    return json({
      preview_hash: hash(),
      checked_through: through(60),
      can_apply: !closed && !missing,
      changed_departments: items.length,
      items,
    });
  }
  if (endpoint === 'booking-changes/apply') {
    applies.push({ key, body });
    const applied = () => json({ preview_hash: body.preview_hash, changed_departments: 1 });
    if (applies.length === 2 && applies[0].key === key) return applied();
    if (body.preview_hash !== hash()) return fail('preview_changed');
    if (blockApply) {
      missing = true;
      return fail('change_blocked');
    }
    version++;
    if (lost) {
      lost = false;
      return route.abort();
    }
    return applied();
  }
  errors.push(endpoint);
  return fail('not_found');
});

const button = (p, name) => p.getByRole('button', { name, exact: true });
const preview = (p) => button(p, 'Предпросмотр').click();
const publish = (p) => button(p, 'Опубликовать');
const choose = (p, name) => p.getByRole('checkbox', { name: 'Выбрать ' + name }).check();
async function open() {
  const p = await context.newPage();
  await p.goto(url);
  await p.getByText('В этом периоде нет сеансов').waitFor();
  return p;
}
async function price(p) {
  await choose(p, 'Альфа');
  await p.getByLabel('Действие').selectOption('price');
  await p.getByLabel('Изменение, %').fill('+12,50');
  await p.getByLabel('Взрослый').check();
  await preview(p);
  await p.getByText(/Станет .*112,50/).waitFor();
}

try {
  const p = await open();
  assert.deepEqual(coverageQueries[0], { bath_id: '1', days: '60', limit: '50', offset: '0' });
  await p.getByLabel('Период, дней').fill('91');
  await button(p, 'Обновить сводку').click();
  await p.getByText(/от 1 до 90 дней/).waitFor();
  assert.equal(coverageQueries.length, 1);
  await p.getByLabel('Период, дней').fill('90');
  await p.getByLabel('На странице').selectOption({ label: '10' });
  await p.getByText(date + ' — ' + through(90) + ' включительно').waitFor();
  await button(p, 'Далее').click();
  await p.getByText('Зал 10', { exact: true }).waitFor();
  assert.deepEqual(coverageQueries.at(-1), { bath_id: '1', days: '90', limit: '10', offset: '10' });
  await button(p, 'Назад').click();
  const link = p.locator('.dates a').first();
  assert.equal(await link.getAttribute('href'), '/admin/tariffs?bath_id=1&department_id=d0&date=' + date);
  await link.click();
  await p.getByText('Действует ' + date).waitFor();
  await p.goBack();
  await choose(p, 'Альфа');
  await choose(p, 'Бета');
  await p.getByLabel('Интервалы').selectOption('closed');
  await preview(p);
  await p.getByText(/Результат не подтверждён/).waitFor();
  await preview(p);
  await p.getByText(/Есть бронь/).waitFor();
  assert.deepEqual(previews[0], previews[1]);
  assert.deepEqual(previews[0].body, { department_ids: ['d0', 'd1'], days: [{ date, slots: [] }] });
  assert.equal(await p.getByText(order).getAttribute('href'), '/admin/orders/' + order);
  assert(await publish(p).isDisabled());
  for (const width of [360, 768, 1280]) {
    await p.setViewportSize({ width, height: 900 });
    assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.QA_SCREENSHOTS) await p.screenshot({ path: 'tmp/booking-' + width + '.png', fullPage: true });
  }
  await p.getByLabel('Интервалы').selectOption('keep');
  assert.equal(await publish(p).count(), 0);
  await p.getByLabel('Тип дня').selectOption('weekend');
  await preview(p);
  await publish(p).waitFor();
  assert.deepEqual(previews.at(-1).body.days, [{ date, day_type: 'weekend' }]);
  assert.equal(applies.length, 0);
  await p.close();

  const first = await open(),
    second = await open();
  await price(first);
  await price(second);
  const before = previews.at(-2);
  const readsBeforePublication = coverageQueries.length;
  assert.deepEqual(before.body, {
    department_ids: ['d0'],
    price_change: { valid_from: date, basis_points: 1250, fields: ['adult'] },
  });
  await publish(first).click();
  await button(first, 'Повторить запрос публикации').click();
  await first.getByText(/Опубликовано\. Изменено отделений/).waitFor();
  await first.getByText('Тарифы v2').waitFor();
  assert(coverageQueries.length > readsBeforePublication);
  assert.deepEqual(applies[0], applies[1]);
  assert.notEqual(applies[0].key, before.key);
  assert.deepEqual(applies[0].body, { ...before.body, preview_hash: '1'.repeat(64) });
  assert(reads.includes('departments/d0/history'));
  await publish(second).click();
  await second.getByText(/Сверьте новый предпросмотр/).waitFor();
  await second.getByText(/Станет .*126,56/).waitFor();
  assert.equal(version, 2);
  assert.equal(applies.length, 3);
  assert.notEqual(applies[2].key, applies[0].key);
  await second.close();

  await first.getByRole('link', { name: /^История/ }).click();
  const restore = first.getByText('Вернуть состояние до изменения');
  await restore.waitFor();
  assert.equal(await restore.count(), 1);
  await restore.click();
  await preview(first);
  await first.getByText(/Станет .*100 ₽/).waitFor();
  assert.deepEqual(previews.at(-1).body, { department_ids: ['d0'], restore_before: 'booking-audit:7' });
  await publish(first).click();
  await first.getByText('Тарифы v3').waitFor();
  await choose(first, 'Альфа');
  await first.getByLabel('Интервалы').selectOption('reset');
  await preview(first);
  await publish(first).waitFor();
  assert.deepEqual(previews.at(-1).body.days, [{ date, reset_slots: true }]);
  blockApply = true;
  await publish(first).click();
  await first.locator('.review .dates a').waitFor();
  assert(await publish(first).isDisabled());
  blockApply = missing = false;
  await first.close();

  role = 'manager';
  const manager = await open();
  await choose(manager, 'Альфа');
  await manager.getByLabel('Действие').selectOption('copy');
  assert.equal(await manager.getByText('Чужая').count(), 0);
  const source = manager.getByLabel('Отделение-источник');
  assert.deepEqual(await source.locator('option').allTextContents(), ['Выберите отделение', 'Бета']);
  await source.selectOption('d1');
  await manager.getByLabel(/Правила бронирования/).check();
  await preview(manager);
  await manager.getByText(/Станет .*детский с 4/).waitFor();
  assert.deepEqual(previews.at(-1).body, { department_ids: ['d0'], source_department_id: 'd1', copy: ['policy'] });
  for (const [code, message] of [
    ['invalid', /Проверьте параметры/],
    ['tariff_limit', /до 200/],
    ['archived_department', /Список обновлён/],
  ]) {
    failNext = code;
    await preview(manager);
    await manager.getByText(message).waitFor();
    assert.equal(await publish(manager).count(), 0);
  }
  assert.equal(await manager.getByLabel('Выбрать Альфа').isChecked(), false);
  await choose(manager, 'Бета');
  await manager.getByLabel('Отделение-источник').selectOption('d0');
  failNext = 'not_found';
  await preview(manager);
  await manager.getByText(/Отделение или запись недоступны/).waitFor();
  assert.equal(await manager.getByLabel('Выбрать Бета').isChecked(), false);
  assert.equal(new Set(previews.map((p) => p.key)).size, previews.length - 1);
  assert.deepEqual(errors, []);
  console.log('API 1.28 UI checks passed');
} finally {
  await browser.close();
}
