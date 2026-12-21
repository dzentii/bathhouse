import { StaffError } from '../core/api/staff';
import { Component } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { Workspace, controls, dirtyGuard } from './workspace';
import { SeatMap, objects } from '../shared/seat-map';
import { Ready } from './readiness';
import { uuidv4 } from '../core/format';
import {
  LayoutEditor,
  Layout,
  LayoutElement,
  ManagedLayout,
  ManagedResource,
  LayoutPatch,
  ArchivedLayouts,
} from '../core/api/contract';
type Seat = Layout['resources'][number];
export interface RowOptions {
  name: string;
  first: number;
  count: number;
  x: number;
  y: number;
  step: number;
  vertical: boolean;
}

export function buildSeatRow(plan: Layout, registry: Pick<ManagedResource, 'label'>[], r: RowOptions): Seat[] | string {
  if (![r.first, r.count, r.x, r.y, r.step].every(Number.isSafeInteger) ||
      r.first < 1 || r.first + r.count > Number.MAX_SAFE_INTEGER || r.count < 1 || r.step < 48 ||
      plan.resources.length + r.count > 500) {
    return 'Укажите целые числа. Нумерация и количество от 1, шаг от 48. В зале до 500 мест.';
  }
  const labels = new Set([...registry, ...plan.resources].map(s => s.label.trim()));
  const seats: Seat[] = [];
  for (let i = 0; i < r.count; i++) {
    const label = String(r.first + i);
    const x = r.x + (r.vertical ? 0 : r.step * i);
    const y = r.y + (r.vertical ? r.step * i : 0);
    if (labels.has(label)) return 'Номер ' + label + ' уже занят. Измените первый номер.';
    if (x < 24 || y < 22 || x > plan.width - 24 || y > plan.height - 22)
      return 'Место ' + label + ' выходит за границы схемы. Сдвиньте ряд или уменьшите шаг.';
    const hit = plan.resources.find(s => {
      const angle = s.rotation * Math.PI / 180;
      const c = Math.abs(Math.cos(angle)), t = Math.abs(Math.sin(angle));
      return Math.abs(x - s.x) * 2 < 48 + c * s.width + t * s.height &&
        Math.abs(y - s.y) * 2 < 44 + t * s.width + c * s.height;
    });
    if (hit) return 'Ряд пересекается с местом ' + hit.label + '. Измените координаты начала.';
    seats.push({ id: '', label, row: r.name.trim(), x, y, width: 48, height: 44, rotation: 0 });
  }
  return seats;
}

export function layoutDelta(state: LayoutEditor, plan: Layout): LayoutPatch {
  const origin = state.draft?.plan ?? state.published;
  const kept = new Set(plan.resources.map((r) => r.id));
  const changes = plan.resources
    .filter((r) => !r.id || JSON.stringify(r) !== JSON.stringify(origin.resources.find((o) => o.id === r.id)))
    .map((s) => ({ ...s, id: s.id || undefined }));
  const removed = origin.resources
    .filter((s) => !kept.has(s.id) && !state.published.resources.some((o) => o.id === s.id))
    .map((s) => s.id);
  return {
    version: state.published.version,
    revision: state.draft?.revision || 0,
    ...(removed.length ? { remove_new_ids: removed } : {}),
    ...(changes.length ? { resources: changes } : {}),
    ...(JSON.stringify(plan.elements) !== JSON.stringify(origin.elements) ? { elements: plan.elements } : {}),
  };
}
@Component({ imports: [...controls, SeatMap, Ready], templateUrl: './hall.html',
  styles: `
    .seat-actions { position: sticky; top: 0; z-index: 2; background: var(--surface, white); padding: 8px; }
    .seat-actions .work-row { margin: 0; }
    .work .remove-seat { color: #962e20; border-color: #b74939; }
    .work .remove-seat:hover:enabled { color: white; background: #962e20; }
  ` })
export class Page extends Workspace {
  state?: LayoutEditor;
  plan?: Layout;
  remote?: LayoutEditor;
  item?: Seat | LayoutElement;
  publishOn = '';
  publishDate = '';
  dateConflict = false;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private scheduleRefresh(at?: string | null) {
    clearTimeout(this.refreshTimer);
    if (!at) return;
    const delay = Math.min(2147483000, Math.max(5000, Date.parse(at) - Date.now() + 1000));
    this.refreshTimer = setTimeout(() => {
      if (this.busy() || document.hidden) this.scheduleRefresh(at);
      else this.refresh();
    }, delay);
  }
  objects = objects;
  kinds = Object.keys(objects) as LayoutElement['kind'][];
  registry: ManagedResource[] = [];
  row?: ManagedResource;
  rowOptions: RowOptions = { name: '', first: 1, count: 5, x: 100, y: 100, step: 70, vertical: false };
  previewOpen = false;
  previewLabels: string[] = [];
  previewSeat(label: string) {
    this.previewLabels = this.previewLabels.includes(label)
      ? this.previewLabels.filter(v => v !== label)
      : [...this.previewLabels, label];
  }
  rowError = '';
  addRow() {
    if (!this.plan || this.current?.mode !== 'session') return;
    const r = this.rowOptions;
    const seats = buildSeatRow(this.plan, this.registry, r);
    if (typeof seats === 'string') {
      this.rowError = seats;
      return;
    }
    this.rowError = '';
    this.plan.resources.push(...seats);
    this.item = seats[0];
    r.first += r.count;
    if (r.vertical) r.x += 80;
    else r.y += 80;
    this.edited();
  }
  outline() {
    if (!this.plan) return;
    const { width: w, height: h, elements } = this.plan;
    const edges = [[w/2, 5, w, 10], [w/2, h-5, w, 10], [5, h/2, 10, h], [w-5, h/2, 10, h]]
      .filter(([x,y,width,height]) => !elements.some(e => e.kind === 'wall' && e.x === x &&
        e.y === y && e.width === width && e.height === height && !e.rotation));
    if (elements.length + edges.length > 200) return this.error.set('На схеме допускается до 200 обозначений.');
    for (const [x,y,width,height] of edges)
      elements.push({ id: uuidv4(), kind: 'wall', label: '', x, y, width, height, rotation: 0 });
    this.note.set(edges.length ? 'Внешние стены добавлены в черновик.' : 'Границы уже есть на схеме.');
    this.edited();
  }
  scheme = 0;
  registryPage = 0;
  sources: { id: string; name: string }[] = [];
  source = '';
  versions: ArchivedLayouts['items'] = [];
  template?: Layout;
  templateId = '';
  difference = '';
  get path() {
    return this.base + '/layout';
  }
  get stale() {
    return this.state?.draft && this.state.draft.plan.version !== this.state.published.version;
  }
  get revision() {
    return this.state?.draft?.revision || 0;
  }
  get canRemove() {
    const s = this.item;
    return !!s && ('kind' in s || !this.state?.published.resources.some((r) => r.id === s.id));
  }
  constructor() {
    super();
    this.life.onDestroy(() => clearTimeout(this.refreshTimer));
    this.run(async () => {
      await this.initScope();
      await this.read();
    });
  }
  async registryLoad() {
    let more = true;
    const rows: ManagedResource[] = [];
    while (more) {
      const p = await this.api.get<ManagedLayout>(this.base + '/resources', { limit: 100, offset: rows.length });
      rows.push(...p.resources);
      more = !!p.limit && p.resources.length === p.limit;
      this.scheme = p.version;
    }
    this.registry = rows;
  }
  async read() {
    clearTimeout(this.refreshTimer);
    this.dateConflict = false;
    this.publishOn = '';
    this.publishDate = '';
    this.previewLabels = [];
    this.plan = undefined;
    this.state = undefined;
    this.remote = undefined;
    this.item = undefined;
    this.row = undefined;
    this.template = undefined;
    this.dirty = false;
    this.registryPage = 0;
    this.versions = [];
    if (!this.dep || this.current?.mode === 'info') return;
    const [s] = await Promise.all([this.api.get<LayoutEditor>(this.path), this.registryLoad()]);
    this.state = s;
    if (!this.life.destroyed) this.scheduleRefresh(s.publish_at);
    this.plan = structuredClone(s.draft?.plan ?? s.published);
    this.rowError = '';
    const labels = [...this.registry, ...this.plan.resources].map(s => Number(s.label)).filter(Number.isSafeInteger);
    this.rowOptions = { name: '', first: Math.max(0, ...labels) + 1, count: 5, x: 100, y: 100, step: 70, vertical: false };
  }
  change() {
    this.run(() => this.read());
  }
  override refresh() {
    if (!this.dirty) this.change();
  }
  get seat() {
    return this.item && !('kind' in this.item) ? this.item : undefined;
  }
  edited() {
    if (!this.plan || !this.state) return;
    this.previewLabels = [];
    this.plan = { ...this.plan };
    this.dirty = JSON.stringify(this.plan) !== JSON.stringify(this.state.draft?.plan ?? this.state.published);
  }
  undoEdits() {
    if (!this.state || !confirm('Отменить несохранённые изменения схемы?')) return;
    this.plan = structuredClone(this.state.draft?.plan ?? this.state.published);
    this.item = undefined;
    this.dirty = false;
  }
  move(p: { x: number; y: number }) {
    if (this.item) {
      Object.assign(this.item, p);
      this.edited();
    }
  }
  add(decor: boolean) {
    const geo = { x: 500, y: 500, width: 48, height: 44, rotation: 0 };
    if (decor) {
      const e: LayoutElement = { ...geo, width: 180, height: 54, id: uuidv4(), kind: 'label', label: '' };
      this.plan!.elements.push(e);
      this.item = e;
    } else {
      const labels = new Set([...this.registry, ...this.plan!.resources].map(r => r.label));
      let number = this.plan!.resources.length + 1;
      while (labels.has(String(number))) number++;
      const s = { ...geo, id: '', label: String(number), row: '' };
      this.plan!.resources.push(s);
      this.item = s;
    }
    this.edited();
  }
  remove() {
    if (!this.canRemove) return;
    const p = this.plan!;
    p.resources = p.resources.filter((r) => r !== this.item);
    p.elements = p.elements.filter((r) => r !== this.item);
    this.item = undefined;
    this.edited();
  }
  async conflict() {
    this.remote = await this.api.get<LayoutEditor>(this.path);
    await this.registryLoad();
  }
  save(template = false) {
    if (this.state?.publish_at || this.remote || !this.plan || !this.state) return;
    const body = template
      ? {
          version: this.state.published.version,
          revision: 0,
          template: { department_id: this.templateId, version: this.template!.version },
        }
      : layoutDelta(this.state, this.plan);
    this.run(
      async () => {
        await this.api.send(this.path + '/draft', body, 'PATCH');
        await this.read();
        this.note.set('Черновик сохранён. Гости видят опубликованную схему.');
      },
      () => this.conflict(),
    );
  }
  action(action: 'publish' | 'discard') {
    if (!this.state || this.busy() || this.dirty || !this.revision || this.remote) return;
    const publish = action === 'publish';
    const when = this.publishOn === 'date' ? this.publishDate : this.publishOn;
    if (publish && (this.state.publish_at || (this.publishOn === 'date' && when < this.tomorrow))) return;
    if (
      !confirm(
        publish
          ? when
            ? 'Запланировать публикацию схемы?'
            : 'Опубликовать схему сейчас?'
          : 'Удалить сохранённый черновик вместе с запланированной публикацией?',
      )
    )
      return;
    const body = {
      version: this.state.published.version,
      revision: this.revision,
      ...(publish && when ? { publish_on: when } : {}),
    };
    this.run(
      async () => {
        this.dateConflict = false;
        try {
          await this.api.send(this.path + '/' + action, body);
        } catch (e) {
          if (e instanceof StaffError && e.code === 'layout_date_conflict') {
            this.dateConflict = true;
            this.error.set('На эту дату есть брони. Выберите первый свободный день.');
            return;
          }
          throw e;
        }
        await this.read();
      },
      () => this.conflict(),
    );
  }
  edit(r?: ManagedResource) {
    this.row = r ? { ...r } : { id: '', x: 500, y: 500, active: true, version: 0, label: '' };
  }
  get selectedResource() {
    const item = this.item;
    return item && !('kind' in item) && !this.canRemove
      ? this.registry.find((r) => r.id === item.id)
      : undefined;
  }
  private resourcePath(id: string) {
    // Colons in legacy seat IDs are valid path characters, including on older servers.
    return this.base + '/resources/' + encodeURIComponent(id).replace(/%3A/g, ':');
  }
  toggleResource(id: string) {
    const r = this.registry.find((entry) => entry.id === id);
    if (!r || this.busy() || this.state?.publish_at || this.dirty || this.revision || this.remote) return;
    const prompt = r.active
      ? `Удалить место «${r.label}» со схемы и из продажи? История заказов сохранится. Вернуть место можно через реестр.`
      : `Восстановить место «${r.label}» на схеме и открыть для продажи?`;
    if (!confirm(prompt)) return;
    this.run(async () => {
      try {
        await this.api.send(this.resourcePath(id), { version: r.version, active: !r.active }, 'PATCH');
      } catch (error) {
        if (error instanceof StaffError && error.code === 'existing_order_conflict') {
          throw new Error(`Место «${r.label}» занято заказом или временно удерживается. Удалить его сейчас нельзя.`);
        }
        if (error instanceof StaffError && error.code === 'existing_block_conflict') {
          throw new Error(`Сначала снимите блокировку места «${r.label}».`);
        }
        throw error;
      }
      await this.read();
      this.note.set(r.active ? 'Место удалено со схемы и перенесено в архив.' : 'Место восстановлено.');
    }, () => this.read());
  }
  register(r: ManagedResource) {
    if (this.state?.publish_at) return;
    if (this.dirty && !dirtyGuard(this)) return;
    this.run(
      async () => {
        const path = this.base + '/resources',
          fields = { label: r.label.trim(), x: r.x, y: r.y };
        if (r.id)
          await this.api.send(
            this.resourcePath(r.id),
            { version: r.version, ...fields, active: r.active },
            'PATCH',
          );
        else await this.api.send(path, { scheme_version: this.scheme, ...fields });
        await this.read();
      },
      async () => {
        await this.conflict();
        const latest = this.registry.find((a) => a.id === r.id);
        if (latest) r.version = latest.version;
      },
    );
  }
  history() {
    this.run(async () => {
      this.versions = await this.api.all<ArchivedLayouts['items'][number]>(this.path + '/versions');
      const catalog = await firstValueFrom(this.api.catalog());
      this.sources = catalog.flatMap((c) =>
        c.departments
          .filter((d) => d.id !== this.dep && d.mode === this.current?.mode)
          .map((d) => ({ id: d.id, name: c.banya.name + ' · ' + d.name })),
      );
    });
  }
  compare(id: string, v?: number) {
    this.run(async () => {
      this.templateId = id;
      const p = 'departments/' + encodeURIComponent(id) + '/layout';
      const src = (this.template = v
        ? await this.api.get<Layout>(p + '/versions/' + v)
        : (await this.api.get<LayoutEditor>(p)).published);
      const dst = this.state!.published.resources.map((s) => s.label),
        labels = src.resources.map((s) => s.label);
      this.difference =
        'Совпадают метки · ' +
        (labels.filter((l) => dst.includes(l)).join(', ') || 'нет') +
        '. Новые · ' +
        (labels.filter((l) => !dst.includes(l)).join(', ') || 'нет') +
        '. Останутся дополнительно · ' +
        (dst.filter((l) => !labels.includes(l)).join(', ') || 'нет');
    });
  }
}
