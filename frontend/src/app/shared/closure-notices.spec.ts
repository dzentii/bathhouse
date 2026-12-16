import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { expect, it, vi } from 'vitest';
import { BookingApi } from '../core/api/booking-api';
import { ClosureNotices } from './closure-notices';

it('shows only public text for the selected visit and reloads overlapping closures independently', async () => {
  const bath = {
    bath_id: 1,
    department_id: '',
    resource_id: '',
    public_reason: '<b>Ремонт</b>',
    mode: 'pause',
    starts_at: '2099-12-19T10:00:00+05:00',
    ends_at: '2099-12-19T12:00:00+05:00',
    buyer_name: 'Скрытое имя',
    phone: 'Скрытый телефон',
  };
  const seat = { ...bath, department_id: 'hall', resource_id: 'x', public_reason: 'Замена лавки', mode: 'cancel' };
  const getClosures = vi
    .fn()
    .mockReturnValueOnce(
      of([
        bath,
        seat,
        { ...seat, department_id: 'other', public_reason: 'Другое отделение' },
        { ...seat, bath_id: 2, public_reason: 'Другая баня' },
      ]),
    )
    .mockReturnValue(of([seat]));
  TestBed.configureTestingModule({ providers: [{ provide: BookingApi, useValue: { getClosures } }] });
  const f = TestBed.createComponent(ClosureNotices);
  const el: HTMLElement = f.nativeElement;
  f.componentRef.setInput('bath', '1');
  f.componentRef.setInput('department', 'hall');
  f.componentRef.setInput('resources', [{ id: 'x', label: '18' }]);
  f.componentRef.setInput('start', bath.starts_at);
  f.componentRef.setInput('end', bath.ends_at);
  await f.whenStable();
  expect(getClosures).toHaveBeenCalledWith('1', 'hall');
  expect(el.textContent).toContain('<b>Ремонт</b>');
  expect(el.textContent).toContain('место 18');
  expect(el.textContent).not.toMatch(/Скрыт|Другая баня|Другое отделение/);
  f.componentInstance.update(new StorageEvent('storage', { key: 'sb-closures' }));
  await f.whenStable();
  expect(el.textContent).not.toContain('Ремонт');
  expect(el.textContent).toContain('Замена лавки');
  f.componentRef.setInput('start', bath.ends_at);
  f.componentRef.setInput('end', '2099-12-19T13:00:00+05:00');
  await f.whenStable();
  expect(el.querySelector('section')).toBeNull();
});
