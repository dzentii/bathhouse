import { describe, expect, it, vi } from 'vitest';
import { buildSeatRow, Page } from './hall';

describe('Published seats', () => {
  it('confirms archive and restore by version without changing coordinates', async () => {
    const send = vi.fn();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    const seat = { id: 'hall:1', version: 3, label: '1', active: true };
    let pending: Promise<void> | undefined;
    const page = {
      resourcePath: Page.prototype['resourcePath'],
      registry: [seat], busy: () => false, api: { send }, base: '/department',
      run: (fn: () => Promise<void>) => { pending = fn(); },
      read: vi.fn(), note: { set: vi.fn() }, revision: 0,
    };
    const toggle = () => Page.prototype.toggleResource.call(page as unknown as Page, seat.id);
    try {
      toggle();
      expect(send).not.toHaveBeenCalled();
      toggle();
      await pending;
      expect(send).toHaveBeenCalledWith('/department/resources/hall:1', { version: 3, active: false }, 'PATCH');
      seat.active = false;
      seat.version++;
      toggle();
      await pending;
      expect(send).toHaveBeenLastCalledWith('/department/resources/hall:1', { version: 4, active: true }, 'PATCH');
      page.revision = 1;
      toggle();
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      confirm.mockRestore();
    }
  });
});

describe('Создание ряда', () => {
  const plan = { version: 1, resources: [], elements: [], width: 1000, height: 1000 };
  const options = { name: ' Б ', first: 3, count: 3, step: 70, x: 100, y: 120, vertical: false };
  it('нумерует места в обоих направлениях', () => {
    expect(buildSeatRow(plan, [], options)).toMatchObject([
      { label: '3', row: 'Б', x: 100 }, { label: '4', x: 170 }, { label: '5', x: 240 },
    ]);
    expect(buildSeatRow(plan, [], { ...options, vertical: true })).toMatchObject([
      { y: 120 }, { y: 190 }, { y: 260 },
    ]);
  });
  it('отклоняет ряд целиком при конфликте, выходе за границы и неверном шаге', () => {
    expect(buildSeatRow(plan, [{ label: '5' }], options)).toContain('занят');
    expect(buildSeatRow(plan, [], { ...options, x: 850 })).toContain('границы');
    expect(buildSeatRow(plan, [], { ...options, step: 20 })).toContain('шаг');
    const seat = { id: 'a', label: '9', row: '', x: 240, y: 165, width: 110, height: 20, rotation: 90 };
    expect(buildSeatRow({ ...plan, resources: [seat] }, [], options)).toContain('пересекается');
    expect(plan.resources).toEqual([]);
  });
});
