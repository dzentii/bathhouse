import { describe, expect, it } from 'vitest';
import { allowed, sections, roles } from '../../core/admin-auth.service';
import { staffMenu, findSections } from './layout';

describe('Staff navigation', () => {
  const homes = {
    owner: 'operations',
    admin: 'operations',
    cashier: 'cashier',
    manager: 'baths',
    accountant: 'reports',
    controller: 'visits',
  };
  for (const role of Object.keys(roles) as (keyof typeof homes)[]) {
    it('keeps every permitted section reachable for ' + role, () => {
      const links = sections
        .filter(([key]) => allowed(role, key, false))
        .map(([key, label]) => ({ path: '/admin/' + key, label }));
      const menu = staffMenu(homes[role], links);
      const paths = [...menu.main, ...menu.groups.flatMap((group) => group.links)].map(
        (link) => link.path,
      );
      expect(paths[0]).toBe('/admin/' + homes[role]);
      // The profile is in the page header for all roles.
      expect([...paths, '/admin/profile'].sort()).toEqual(links.map((l) => l.path).sort());
      expect(new Set(paths).size).toBe(paths.length);
    });
  }
});

it('finds actions only within permitted sections and accepts е instead of ё', () => {
  const links = [
    { path: '/admin/reports', label: 'Отчёты' },
    { path: '/admin/cashier', label: 'Касса' },
  ];
  expect(findSections(links, ' отчеты ')).toEqual([links[0]]);
  expect(findSections(links, 'БИЛЕТ продать')).toEqual([links[1]]);
  expect(findSections(links, 'возврат')).toEqual([]);
});
