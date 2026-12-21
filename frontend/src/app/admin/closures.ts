import { Component } from '@angular/core';
import { Workspace, controls, iso, local } from './workspace';
import { addDays } from '../core/format';
import { Layout, Block, BlockPreview, BookingConfig, OccupancyItem } from '../core/api/contract';
import { SeatMap } from '../shared/seat-map';
const path = 'resource-blocks';
export function intersection(b: Block, ids: string[], start: string, end: string) {
  const starts_at = Date.parse(start) > Date.parse(b.starts_at) ? start : b.starts_at,
    ends_at = Date.parse(end) < Date.parse(b.ends_at) ? end : b.ends_at;
  const resource_ids = b.resource_ids.filter((id) => ids.includes(id));
  return resource_ids.length && Date.parse(starts_at) < Date.parse(ends_at)
    ? { version: b.version, resource_ids, starts_at, ends_at }
    : undefined;
}
@Component({
  imports: [...controls, SeatMap],
  templateUrl: './closures.html',
  styleUrl: './closures.scss',
})
export class Page extends Workspace {
  plan?: Layout;
  ids: string[] = [];
  rows: string[] = [];
  reason = '';
  occupancy?: Record<string, string>;
  get freeIds() {
    return this.plan?.resources.filter(r => this.occupancy?.[r.label] === 'free').map(r => r.id) ?? [];
  }
  get hasBlocked() {
    return this.labels(this.ids).some(label => this.occupancy?.[label] === 'blocked');
  }
  get protectedSelection() {
    return this.labels(this.ids).some(label => ['booked','held'].includes(this.occupancy?.[label] ?? ''));
  }
  periodChanged() {
    this.occupancy = undefined;
    this.blocks = [];
    this.invalidate();
  }
  check?: BlockPreview;
  blocks: Block[] = [];
  off = 0;
  resource = this.params['resource_id'] || '';
  active = '';
  listOpen = false;
  editing?: Block;
  start = '';
  end = '';
  from = (this.params['date'] || this.today) + 'T09:00';
  until = (this.params['date'] || this.today) + 'T21:00';
  intervals: BookingConfig['schedule']['week'][string] = [];
  constructor() {
    super();
    this.run(async () => {
      await this.initScope();
      await this.read();
    });
  }
  get days() {
    return (Date.parse(iso(this.until)) - Date.parse(iso(this.from))) / 86400000;
  }
  get valid() {
    return this.days > 0 && this.days <= 366 && this.ids.length > 0 && this.ids.length <= 500;
  }
  get window() {
    return {
      department_id: this.dep,
      resource_ids: this.ids,
      starts_at: iso(this.from),
      ends_at: iso(this.until),
    };
  }
  async read() {
    this.plan = undefined;
    this.occupancy = undefined;
    this.invalidate();
    this.intervals = [];
    this.ids = [];
    this.editing = undefined;
    this.blocks = [];
    this.off = 0;
    if (!this.dep || this.current?.mode === 'info') return;
    this.plan = await this.api
      .get<{ published: Layout }>(this.base + '/layout')
      .then((v) => v.published);
    this.rows = [...new Set(this.plan.resources.map((r) => r.row).filter(Boolean))];
    if (this.resource && this.plan.resources.some((r) => r.id === this.resource))
      this.ids = [this.resource];
    await this.fetch();
  }
  times() {
    this.run(async () => {
      const { schedule } = await this.api.get<BookingConfig>(
        'schedules/' + encodeURIComponent(this.dep),
      );
      const day = this.from.slice(0, 10);
      this.intervals =
        schedule.exceptions[day] ?? schedule.week[new Date(day + 'T12:00Z').getUTCDay()] ?? [];
      if (!this.intervals.length)
        this.note.set('На выбранную дату нет сеансов. Время можно указать вручную.');
    });
  }
  selectTime(t: { start: string; end: string }) {
    const day = this.from.slice(0, 11);
    this.from = day + t.start;
    this.until = t.end === '24:00' ? addDays(day.slice(0, 10), 1) + 'T00:00' : day + t.end;
    this.occupancy = undefined;
    this.invalidate();
    this.list(0);
  }
  change() {
    this.resource = '';
    this.run(() => this.read());
  }
  override refresh() {
    if (this.plan) this.list(this.off);
  }
  invalidate() {
    this.check = undefined;
  }
  labels(ids: string[]) {
    return ids.map((id) => this.plan?.resources.find((r) => r.id === id)?.label || id);
  }
  pick(row: string) {
    this.ids = this.plan!.resources.filter(r => (!row || r.row === row) &&
      !['booked','held'].includes(this.occupancy?.[r.label] ?? '')).map(r => r.id);
    this.invalidate();
  }
  toggle(label: string) {
    const id = this.plan!.resources.find((r) => r.label === label)!.id;
    this.ids = this.ids.includes(id) ? this.ids.filter((i) => i !== id) : [...this.ids, id];
    this.invalidate();
  }
  async fetch() {
    const from = iso(this.from), until = iso(this.until);
    if (!(this.days > 0 && this.days <= 366)) return;
    const blocks = (
      await this.api.get<{ items: Block[] }>(path, {
        department_id: this.dep,
        resource_id: this.resource,
        active: this.active,
        from: iso(this.from),
        until: iso(this.until),
        limit: 25,
        offset: this.off,
      })
    ).items;
    if (from !== iso(this.from) || until !== iso(this.until)) return;
    this.blocks = blocks;
    this.occupancy = undefined;
    if (this.days > 31 || !this.plan) return;
    const items = await this.api.all<OccupancyItem>(this.base + '/occupancy', { from, until });
    if (from !== iso(this.from) || until !== iso(this.until)) return;
    const states = new Map<string, string>();
    for (const i of items) {
      if (i.state === 'booked' || !states.has(i.resource_id) || states.get(i.resource_id) === 'blocked')
        states.set(i.resource_id, i.state);
    }
    this.occupancy = Object.fromEntries(this.plan.resources.map(r => [r.label, states.get(r.id) ?? 'free']));
    this.ids = this.ids.filter(id => !['booked','held'].includes(states.get(id) ?? ''));
  }
  list(n: number) {
    this.off = n;
    this.invalidate();
    this.run(() => this.fetch());
  }
  async inspect(offset = 0) {
    const sig = JSON.stringify(this.window);
    const c = await this.api.send<BlockPreview>(path + '/preview', this.window, 'POST', {
      limit: 25,
      offset,
    });
    if (sig === JSON.stringify(this.window)) this.check = c;
  }
  preview(n: number) {
    this.run(() => this.inspect(n));
  }
  block() {
    if (!this.check?.can_block || !this.valid || this.protectedSelection || !this.reason.trim()) return;
    const body = {
      ...this.window,
      scheme_version: this.check.scheme_version,
      reason: this.reason.trim(),
    };
    this.run(
      async () => {
        await this.api.send(path, body);
        this.reason = '';
        this.listOpen = true;
        this.off = 0;
        this.note.set('Блокировка создана.');
        this.invalidate();
        await this.fetch();
      },
      async () => {
        this.invalidate();
        await this.inspect();
        await this.fetch();
      },
    );
  }
  edit(b: Block) {
    this.listOpen = true;
    this.editing = { ...b };
    this.dirty = true;
    this.start = local(b.starts_at);
    this.end = local(b.ends_at);
  }
  patch(b: Block) {
    this.run(
      async () => {
        await this.api.send(
          path + '/' + b.id,
          {
            version: b.version,
            reason: b.reason,
            ...(this.start !== local(b.starts_at) ? { starts_at: iso(this.start) } : {}),
            ...(this.end !== local(b.ends_at) ? { ends_at: iso(this.end) } : {}),
          },
          'PATCH',
        );
        this.editing = undefined;
        this.dirty = false;
        this.note.set('Блокировка изменена.');
        this.invalidate();
        await this.fetch();
      },
      async () => {
        await this.fetch();
        const v = this.blocks.find((r) => r.id === b.id);
        if (v) b.version = v.version;
      },
    );
  }
  part(b: Block) {
    return intersection(b, this.ids, iso(this.from), iso(this.until));
  }
  release(b: Block) {
    const p = this.part(b);
    if (
      !p ||
      !confirm(
        'Снять только ' +
          this.labels(p.resource_ids).join(', ') +
          ' · ' +
          this.dt(p.starts_at) +
          ' — ' +
          this.dt(p.ends_at) +
          '?',
      )
    )
      return;
    this.run(
      async () => {
        await this.api.send(path + '/' + b.id + '/release', p);
        this.note.set('Блокировка снята для выбранных мест и времени.');
        this.invalidate();
        await this.fetch();
      },
      () => this.fetch(),
    );
  }
  remove(b: Block) {
    if (confirm('Снять всю блокировку, включая остальные места и время?'))
      this.run(
        async () => {
          await this.api.send(path + '/' + b.id, undefined, 'DELETE', { version: b.version });
          this.note.set('Блокировка полностью снята.');
          this.invalidate();
          await this.fetch();
        },
        () => this.fetch(),
      );
  }
  bulk() {
    if (!this.valid || this.days > 31) return;
    const body = this.window;
    this.run(
      async () => {
        const all = await this.api.all<Block>(path, {
          department_id: body.department_id,
          active: true,
          from: body.starts_at,
          until: body.ends_at,
        });
        const count = all.filter((b) =>
          intersection(b, body.resource_ids, body.starts_at, body.ends_at),
        ).length;
        if (!count || count > 100) throw new Error('В области должно быть от 1 до 100 блокировок');
        if (
          !confirm(
            'Снять пересечение с ' +
              count +
              ' блокировками для ' +
              body.resource_ids.length +
              ' мест?',
          )
        )
          return;
        await this.api.send(path + '/release', body);
        this.note.set('Блокировки сняты в выбранной области.');
        this.invalidate();
        await this.fetch();
      },
      () => this.fetch(),
    );
  }
}
