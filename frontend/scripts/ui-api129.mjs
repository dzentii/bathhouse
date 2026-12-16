// Run from frontend after npm run build. All requests stay in Playwright.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const browser = await chromium.launch({ channel: process.env.QA_BROWSER || 'chrome', headless: true });
const errors = [],
  writes = [];
const owner = {
  id: 'boss',
  display_name: 'Директор',
  username: 'boss',
  role: 'owner',
  bath_ids: null,
  effective_bath_ids: null,
  active: true,
  version: 4,
};
let worker = {
  id: 'worker',
  display_name: 'Заведующий',
  username: 'user',
  role: 'manager',
  active: true,
  version: 3,
  bath_ids: [1],
};
const bath = {
  id: 1,
  name: 'Постоянная',
  address: 'Адрес',
  description: 'Баня',
  active: true,
  version: 5,
  sync_status: 'ready',
};
const other = { ...bath, id: 2, name: 'Временная' };
const department = {
  id: 'counter',
  bath_id: 1,
  mode: 'info',
  active: true,
  version: 9,
  name: 'Касса',
  description: 'Описание',
  sync_status: 'ready',
};
let summaries = 0,
  conflict = true,
  lost = true,
  revoked = false,
  profileReads = 0;
const employee = () => {
  const grant = worker.temporary_access;
  const active = grant && Date.parse(grant.starts_at) <= Date.now() && Date.now() < Date.parse(grant.ends_at);
  return { ...worker, effective_bath_ids: active ? [1, 2] : [1] };
};
async function tab(token) {
  const ctx = await browser.newContext({ baseURL: 'http://localhost', viewport: { width: 390, height: 900 } });
  ctx.setDefaultTimeout(9000);
  await ctx.addInitScript((t) => {
    if (location.hostname === 'localhost')
      sessionStorage.setItem('sb-admin-session', JSON.stringify({ name: 'QA', token: t }));
  }, token);
  const p = await ctx.newPage();
  p.on('dialog', (d) => d.accept());
  p.on('pageerror', (e) => errors.push(e.message));
  await ctx.route('**/*', async (route) => {
    const req = route.request(),
      { hostname, pathname } = new URL(req.url());
    if (hostname !== 'localhost') return route.abort();
    if (!pathname.startsWith('/api/')) {
      const file = /^\/[\w.-]+\.(js|css)$/.test(pathname) ? pathname : '/index.html';
      return route.fulfill({
        body: await readFile('dist/frontend/browser' + file),
        contentType: file.endsWith('js') ? 'application/javascript' : file.endsWith('css') ? 'text/css' : 'text/html',
      });
    }
    const path = pathname.slice('/api/v1/admin/'.length);
    const json = (data, status = 200) => route.fulfill({ status, json: data });
    const body = req.postDataJSON();
    if (path === 'sessions' && req.method() === 'POST') return json({ access_token: 'renewed' }, 201);
    const auth = req.headers().authorization;
    if (revoked && ['Bearer first', 'Bearer second'].includes(auth))
      return json({ error: { code: 'unauthorized' } }, 401);
    const boss = auth === 'Bearer owner';
    if (path === 'me') {
      if (!boss) profileReads++;
      return json({ session_id: token, employee: boss ? owner : employee() });
    }
    if (req.method() === 'PATCH') {
      const key = req.headers()['x-idempotency-key'];
      if (!/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/.test(key || '')) errors.push('UUID');
      writes.push({ key, path, body });
      if (path === 'baths/1') {
        if (conflict) {
          conflict = false;
          bath.version++;
          return json({ error: { code: 'version_conflict' } }, 409);
        }
        if (lost) {
          lost = false;
          return route.abort();
        }
        bath.version++;
        bath.active = body.active;
        return json({ ...bath, sync_status: 'pending' }, 202);
      }
      if (path === 'departments/counter') {
        department.version++;
        department.active = body.active;
        return json({ ...department, sync_status: 'pending' }, 202);
      }
      if (path === 'employees/worker') {
        worker.version++;
        if (body.temporary_access) worker.temporary_access = body.temporary_access;
        if (body.clear_temporary_access) delete worker.temporary_access;
        if (body.revoke_sessions) revoked = true;
        return json(employee());
      }
      if (path === 'employees/boss') return json({ ...owner, version: 5 });
    }
    if (path === 'baths')
      return json({ items: boss || employee().effective_bath_ids.includes(2) ? [bath, other] : [bath] });
    if (path === 'baths/1') return json(bath);
    if (path === 'baths/1/readiness') {
      summaries++;
      const item = {
        active: true,
        active_orders: 2,
        inside_guests: 3,
        ready: true,
        has_availability: false,
        sync_status: 'ready',
        configuration: { issues: [], first_unpriced_at: null },
        issues: [],
        mode: 'session',
        version: 1,
      };
      return json({
        bath_id: 1,
        active: bath.active,
        version: bath.version,
        checked_at: '2027-01-03T08:30:00Z',
        checked_through: '2027-01-10',
        ready: false,
        has_availability: true,
        issues: ['departments_not_ready'],
        items: [
          { ...item, department_id: 'full', name: 'Все места заняты' },
          { ...item, department_id: 'paused', name: 'Пауза', ready: false, issues: ['sales_paused'] },
          { ...item, department_id: 'room', mode: 'sauna', name: 'Сауна', has_availability: true },
          { ...item, department_id: 'old', name: 'Отдельный архив', active: false, ready: false, issues: ['archived'] },
          {
            ...item,
            department_id: department.id,
            name: department.name,
            mode: 'info',
            configuration: null,
            ready: false,
            active_orders: 7,
          },
        ],
      });
    }
    if (path === 'baths/1/departments') return json({ items: [department] });
    if (path === 'baths/2/departments')
      return json({ items: [{ ...department, id: 'temp', bath_id: 2, name: 'Временный зал', sync_status: 'error' }] });
    if (path === 'departments/temp')
      return json({
        ...department,
        id: 'temp',
        bath_id: 2,
        name: 'Временный зал',
        sync_status: 'error',
        sync_error: 'Ошибка схемы',
      });
    if (path === 'departments/counter' || path === 'departments/counter/info') return json(department);
    if (path === 'walkins/counter')
      return json({ policy: { version: 1, enabled: false, unit_kopecks: 5000 }, available: 1, occupied: 0 });
    if (path === 'employees') return json({ items: [employee(), owner] });
    if (path === 'employees/worker') return json(employee());
    if (path === 'employees/boss') return json(owner);
    if (['orders', 'cashier/shifts', 'sessions'].includes(path)) return json({ items: [] });
    errors.push(path);
    return json({}, 404);
  });
  return p;
}
const button = (p, name) => p.getByRole('button', { name, exact: true });
try {
  const p = await tab('owner');
  await p.goto('/admin/baths/1/readiness');
  await p.getByText('Есть свободные интервалы').waitFor();
  await p.getByText('Без онлайн-бронирования').waitFor();
  await p.getByText('Правила продаж').waitFor();
  assert.match(await p.locator('article').first().innerText(), /Настройки — готовы · Свободное время — нет/);
  assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await p.getByText('Карточка бани').click();
  await p.getByLabel('Показывать в каталоге').uncheck();
  const archive = async () => {
    await button(p, 'Сохранить изменения').click();
    const modal = p.getByRole('dialog');
    await modal.getByText(/Действующих заказов — 7/).waitFor();
    await button(modal, 'Архивировать').click();
  };
  await archive();
  await p.getByText(/Данные обновлены/).waitFor();
  assert.deepEqual(writes[0].body, { active: false, version: 5 });
  await archive();
  await button(p, 'Повторить запрос').click();
  await p.getByText('Синхронизация завершена.').waitFor();
  assert.equal(summaries, 3);
  assert.deepEqual(writes[1].body, { active: false, version: 6 });
  assert.notEqual(writes[0].key, writes[1].key);
  assert.deepEqual(writes[1], writes[2]);
  await p.getByLabel('Показывать в каталоге').check();
  await button(p, 'Сохранить изменения').click();
  await p.getByText('Синхронизация завершена.').waitFor();
  assert.deepEqual(writes.at(-1).body, { active: true, version: 7 });
  assert(writes.every((x) => x.path === 'baths/1'));
  await p.getByText('Готовность и свободное время').click();
  await p.locator('article').filter({ hasText: 'Отдельный архив' }).getByText('Отделение в архиве').waitFor();
  await p.goto('/admin/departments?bath_id=1&department_id=counter');
  await p.getByLabel('Активно', { exact: true }).uncheck();
  await button(p, 'Сохранить карточку').click();
  const modal = p.getByRole('dialog');
  await modal.getByText(/Действующих заказов — 7/).waitFor();
  assert.equal(await modal.getByText('Сауна').count(), 0);
  await button(modal, 'Архивировать').click();
  await p.getByText(/Версия 10/).waitFor();
  assert.deepEqual(writes.at(-1).body, { version: 9, active: false });
  await p.goto('/admin/employees');
  await button(p, 'Заведующий · user').click();
  await p.getByLabel('Временное назначение').selectOption('replace');
  await p.getByRole('checkbox', { name: 'Временная', exact: true }).last().check();
  await p.getByLabel('Начало включительно').fill('2026-01-01T10:00');
  await p.getByLabel('Конец, не включая').fill('2099-01-01T11:00');
  await button(p, 'Сохранить').click();
  await p.getByText('Сотрудник сохранён').waitFor();
  assert.deepEqual(writes.at(-1).body, {
    version: 3,
    temporary_access: { bath_ids: [2], starts_at: '2026-01-01T10:00:00+05:00', ends_at: '2099-01-01T11:00:00+05:00' },
  });
  await p.getByLabel('Временное назначение').selectOption('clear');
  await button(p, 'Сохранить').click();
  await p.getByText('Сотрудник сохранён').waitFor();
  assert.deepEqual(writes.at(-1).body, { version: 4, clear_temporary_access: true });
  console.log('Readiness, archive, conflict, retry and employee edits passed');
  const first = await tab('first'),
    second = await tab('second');
  worker.temporary_access = {
    bath_ids: [2],
    starts_at: new Date(Date.now() + 2200).toISOString(),
    ends_at: new Date(Date.now() + 6500).toISOString(),
  };
  await Promise.all([first, second].map((tab) => tab.goto('/admin/departments?bath_id=1')));
  const scope = first.locator('work-scope select').first();
  const permanent = second.getByLabel('Название', { exact: true });
  const temporary = second.locator('work-scope select').first().locator('option', { hasText: 'Временная' });
  await scope.waitFor();
  await first.getByText(/Версия 10/).waitFor();
  assert.equal(await scope.locator('option').count(), 1);
  await permanent.fill('Локальные правки');
  await temporary.waitFor({ state: 'attached' });
  await scope.selectOption({ label: 'Временная' });
  await first.getByText('Ошибка схемы').waitFor();
  await first.getByText('Выберите баню заново').waitFor();
  await temporary.waitFor({ state: 'detached' });
  assert.equal(await permanent.inputValue(), 'Локальные правки');
  assert.equal(await second.getByText('Выберите баню заново').count(), 0);
  assert(profileReads >= 3);
  assert.equal(await first.getByText('Ошибка схемы').count(), 0);
  await button(first, 'Постоянная').click();
  await first.getByText(/Версия 10/).waitFor();
  assert.equal(await scope.locator('option').count(), 1);
  await second.goto('/admin/baths');
  await second.getByText('Постоянная').waitFor();
  await button(p, 'Завершить все сеансы').click();
  await p.getByText(/Все сеансы завершены/).waitFor();
  assert.deepEqual(writes.at(-1).body, { version: 5, revoke_sessions: true });
  for (const tab of [first, second]) {
    await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
    await tab.waitForURL('**/admin/login*');
    await tab.locator('#lg').fill('user');
    await tab.locator('#pw').fill('test-password-123');
    await button(tab, 'Войти').click();
    await tab.getByText('Постоянная').waitFor();
  }
  await button(p, 'Директор · boss').click();
  await p.waitForFunction(() => document.querySelector('input[autocomplete=off]')?.value === 'boss');
  await button(p, 'Завершить все сеансы').click();
  await p.waitForURL('**/admin/login*');
  assert.deepEqual(errors, []);
  console.log('Access boundaries, session revocation and repeat login passed');
} finally {
  await browser.close();
}
