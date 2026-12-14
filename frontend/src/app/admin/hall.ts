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
@Component({ imports: [...controls, SeatMap, Ready], templateUrl: './hall.html' })
export class Page extends Workspace {
  state?: LayoutEditor;
  plan?: Layout;
  remote?: LayoutEditor;
  item?: Seat | LayoutElement;
  objects = objects;
  kinds = Object.keys(objects) as LayoutElement['kind'][];
  registry: ManagedResource[] = [];
  row?: ManagedResource;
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
    this.plan = structuredClone(s.draft?.plan ?? s.published);
  }
  change() {
    this.run(() => this.read());
  }
  override refresh() {
    if (!this.dirty) this.change();
  }
  pick(label: string) {
    this.item = this.plan?.resources.find((r) => r.label === label);
  }
  move(p: { x: number; y: number }) {
    if (this.item) {
      Object.assign(this.item, p);
      this.dirty = true;
    }
  }
  add(decor: boolean) {
    const geo = { x: 500, y: 500, width: 48, height: 44, rotation: 0 };
    if (decor) {
      const e: LayoutElement = { ...geo, id: uuidv4(), kind: 'label', label: '' };
      this.plan!.elements.push(e);
      this.item = e;
    } else {
      const s = { ...geo, id: '', label: 'Место ' + (this.plan!.resources.length + 1), row: '' };
      this.plan!.resources.push(s);
      this.item = s;
    }
    this.dirty = true;
  }
  remove() {
    if (!this.canRemove) return;
    const p = this.plan!;
    p.resources = p.resources.filter((r) => r !== this.item);
    p.elements = p.elements.filter((r) => r !== this.item);
    this.item = undefined;
    this.dirty = true;
  }
  async conflict() {
    this.remote = await this.api.get<LayoutEditor>(this.path);
    await this.registryLoad();
  }
  save(template = false) {
    if (this.remote || !this.plan || !this.state) return;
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
    if (
      !this.state ||
      !this.revision ||
      this.dirty ||
      !confirm(action === 'publish' ? 'Опубликовать схему для гостей?' : 'Удалить сохранённый черновик?')
    )
      return;
    this.run(
      async () => {
        await this.api.send(this.path + '/' + action, {
          version: this.state!.published.version,
          revision: this.revision,
        });
        await this.read();
      },
      () => this.conflict(),
    );
  }
  edit(r?: ManagedResource) {
    this.row = r ? { ...r } : { id: '', x: 500, y: 500, active: true, version: 0, label: '' };
  }
  register(r: ManagedResource) {
    if (this.dirty && !dirtyGuard(this)) return;
    this.run(
      async () => {
        const path = this.base + '/resources',
          fields = { label: r.label.trim(), x: r.x, y: r.y };
        if (r.id)
          await this.api.send(
            path + '/' + encodeURIComponent(r.id),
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
