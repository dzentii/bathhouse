import { Component, computed, input, output } from '@angular/core';
import { Layout } from '../core/api/contract';

export function displaySeats(plan: Layout) {
  return plan.resources.map((s) => {
    let side = Math.min(52, 2 * Math.min(s.x, s.y, plan.width - s.x, plan.height - s.y) - 4);
    for (const other of plan.resources) {
      if (s === other) continue;
      const dx = Math.abs(other.x - s.x);
      const dy = Math.abs(other.y - s.y);
      // Leave space for both markers, including a larger neighbour.
      side = Math.min(side, Math.max(dx, dy) - 6,
        Math.max(2 * dx - other.width, 2 * dy - other.height) - 6);
    }
    const angle = s.rotation * Math.PI / 180;
    side = Math.floor(side / (Math.abs(Math.cos(angle)) + Math.abs(Math.sin(angle))));
    return { ...s, width: Math.max(s.width, side), height: Math.max(s.height, side) };
  });
}

export const objects = {
  wall: 'Стена',
  washing_entrance: 'Вход в моечную',
  window: 'Окно',
  door: 'Дверь',
  entrance: 'Вход',
  exit: 'Выход',
  plunge_pool: 'Купель',
  pool: 'Бассейн',
  shower: 'Душ',
  bench: 'Скамья',
  column: 'Колонна',
  stairs: 'Лестница',
  label: 'Надпись',
  emergency_exit: 'Аварийный выход',
  passage: 'Проход',
  steam_room: 'Парная',
  restroom: 'Санузел',
  changing_room: 'Раздевалка',
  mirror: 'Зеркало',
  furniture: 'Мебель',
  locker: 'Шкаф',
  hanger: 'Вешалка',
  technical: 'Техническая зона',
  rectangle: 'Прямоугольник',
  other: 'Ориентир',
};
@Component({
  selector: 'seat-map',
  template: `
    <div class="map-tools">
      <button type="button" class="chip" (click)="zoom = zoom + 0.25" [disabled]="zoom >= 3">Увеличить</button>
      <button type="button" class="chip" (click)="zoom = zoom - 0.25" [disabled]="zoom <= 0.75">Уменьшить</button>
    </div>
    <div class="view" tabindex="0" aria-label="Схема зала">
      <svg
        [style.width.%]="zoom * 100"
        [attr.viewBox]="frame().box"
        [style.min-width.px]="frame().minWidth * zoom"
        (click)="position($event)"
      >
        @for (e of plan().elements; track e.id) {
          <g
            class="decor"
            [attr.data-kind]="e.kind"
            [attr.aria-label]="objects[e.kind]"
            [attr.transform]="transform(e)"
            (click)="object.emit($index); $event.stopPropagation()"
          >
            <rect [attr.x]="-e.width / 2" [attr.y]="-e.height / 2" [attr.width]="e.width" [attr.height]="e.height" />
            @if (e.kind !== 'wall' || e.label) { <text dominant-baseline="central" [style.font-size.px]="Math.min(18, e.height * 0.7, e.width / (0.62 * (e.label || objects[e.kind]).length))">{{ e.label || objects[e.kind] }}</text> }
          </g>
        }
        @for (s of seats(); track $index) {
          @let label = s.label;@let on = selected().includes(label);@let free = !state() || state()![label] === 'free';
          <g
            [class.picked]="on"
            [class.closed]="!free"
            [class.releasable]="allowBlocked() && state()?.[label] === 'blocked'"
            [class.online]="state()?.[label] === 'online'"
            [class.counter]="state()?.[label] === 'counter'"
            [attr.aria-label]="'Место ' + label + ', ' + words[state()?.[label] || 'free']"
            [class.conflict]="conflicts().includes(label)"
            [class.draggable]="editable()"
            (pointerdown)="beginDrag($event, $index)"
            (pointermove)="moveDrag($event)"
            (pointerup)="endDrag($event)"
            (lostpointercapture)="cancelDrag($event)"
            [attr.transform]="transform(drag?.index === $index ? drag!.preview : s)"
            (click)="$event.stopPropagation(); (free || (allowBlocked() && state()?.[label] === 'blocked')) && choose.emit(label); free && seatIndex.emit($index)"
          >
            <rect
              [attr.x]="-s.width / 2"
              [attr.y]="-s.height / 2"
              [attr.width]="s.width"
              [attr.height]="s.height"
              rx="6"
            />
            <text dominant-baseline="central" [style.font-size.px]="labelSize(s, on || !free)">{{ on ? '✓ ' : free ? '' : state()?.[label] === 'counter' ? 'К ' : state()?.[label] === 'online' ? 'О ' : '× ' }}{{ label }}</text>
            @if (s.row) {
              <text [attr.y]="-s.height / 2 - 5">{{ s.row }}</text>
            }
          </g>
        }
      </svg>
    </div>
    @if (list()) {
      <p>✓ Выбрано · × Недоступно · серые объекты — ориентиры</p>
      <details>
        <summary>Места списком</summary>
        <div class="map-tools">
          @for (r of plan().resources; track $index) {
            <button
              type="button"
              class="chip"
              [class.on]="selected().includes(r.label)"
              [disabled]="!!state() && state()![r.label] !== 'free' && !(allowBlocked() && state()![r.label] === 'blocked')"
              [attr.aria-pressed]="selected().includes(r.label)"
              (click)="choose.emit(r.label)"
            >
              {{ r.row }} {{ r.label }} ·
              {{ selected().includes(r.label) ? 'Выбрано' : words[state()?.[r.label] || 'free'] }}
            </button>
          }
        </div>
      </details>
    }
  `,
  styles: `
    :host {
      display: block;
      min-width: 0;
    }
    .map-tools {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      margin: 8px 0;
    }
    .view {
      overflow: auto;
      max-height: 65vh;
      background: #faf8f3;
      border: 1px solid var(--line);
    }
    svg {
      display: block;
    }
    g {
      cursor: pointer;
    }
    rect {
      stroke: #2f5d4a;
      stroke-width: 2;
      vector-effect: non-scaling-stroke;
      fill: white;
    }
    g:not(.decor) text { font-weight:600; }
    text {
      font: 18px sans-serif;
      text-anchor: middle;
      fill: #1f2a25;
    }
    .draggable { touch-action: none; user-select: none; cursor: grab; }
    .draggable:active { cursor: grabbing; }
    .decor rect {
      fill: #e2ded1;
      stroke: #857c68;
    }
    .decor[data-kind='window'] rect {
      fill: #d7effb;
      stroke: #397999;
    }
    .decor[data-kind='washing_entrance'] rect {
      fill: #cbe8db;
      stroke: #2f5d4a;
      stroke-dasharray: 6 3;
    }
    .decor[data-kind='technical'] rect { fill: #f3d9d4; stroke: #963726; stroke-dasharray: 6 3; }
    .decor[data-kind='emergency_exit'] rect { fill: #b6eacf; stroke: #16623f; }
    .picked rect {
      fill: #2f5d4a;
    }
    .picked text {
      fill: white;
    }
    .closed rect {
      fill: #ccc;
    }
    .closed {
      cursor: default;
    }
    .releasable { cursor: pointer; }
    .releasable rect { fill: #f9ded8; stroke: #963726; }
    .releasable.picked rect { fill: #2f5d4a; }
    .online rect {
      fill: #d3ebff;
      stroke: #205680;
    }
    .online { opacity: 1; }
    .counter rect {
      fill: #f7d682;
      stroke: #8d5b14;
    }
    .counter {
      opacity: 1;
    }
    .conflict rect {
      stroke: #862912;
      stroke-width: 5;
    }
    summary {
      cursor: pointer;
      padding: 12px 0;
    }
  `,
})
export class SeatMap {
  plan = input.required<Layout>();
  state = input<Record<string, string>>();
  selected = input<string[]>([]);
  conflicts = input<string[]>([]);
  allowBlocked = input(false);
  editable = input(false);
  drag?: { index: number; pointer: number; start: DOMPoint; preview: Layout['resources'][number] };
  beginDrag(e: PointerEvent, index: number) {
    if (!this.editable() || !e.isPrimary || e.button !== 0) return;
    const group = e.currentTarget as SVGGElement;
    const matrix = group.ownerSVGElement?.getScreenCTM();
    if (!matrix) return;
    group.setPointerCapture(e.pointerId);
    const start = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
    this.drag = { index, pointer: e.pointerId, start, preview: this.plan().resources[index] };
  }
  moveDrag(e: PointerEvent) {
    const d = this.drag;
    if (!d || d.pointer !== e.pointerId) return;
    const matrix = (e.currentTarget as SVGGElement).ownerSVGElement?.getScreenCTM();
    if (!matrix) return;
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
    const plan = this.plan(), s = plan.resources[d.index];
    d.preview = { ...s,
      x: Math.max(0, Math.min(plan.width, Math.round(s.x + p.x - d.start.x))),
      y: Math.max(0, Math.min(plan.height, Math.round(s.y + p.y - d.start.y))),
    };
  }
  endDrag(e: PointerEvent) {
    const d = this.drag;
    if (!d || d.pointer !== e.pointerId) return;
    this.drag = undefined;
    const s = this.plan().resources[d.index];
    const { x, y } = d.preview;
    if (this.editable() && (x !== s.x || y !== s.y)) {
      this.seatIndex.emit(d.index);
      this.place.emit({ x, y });
    }
  }
  cancelDrag(e: PointerEvent) {
    if (this.drag?.pointer === e.pointerId) this.drag = undefined;
  }
  list = input(true);
  choose = output<string>();
  seatIndex = output<number>();
  object = output<number>();
  place = output<{ x: number; y: number }>();
  // Scale only rendered markers. Never persist their display dimensions.
  readonly seats = computed(() => displaySeats(this.plan()));
  // Keep the full coordinate space when positioning objects in the editor.
  readonly frame = computed(() => {
    const plan = this.plan();
    const full = { box: `0 0 ${plan.width} ${plan.height}`, minWidth: 480 };
    if (this.editable() || !this.seats().length) return full;
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const item of [...this.seats(), ...plan.elements]) {
      const angle = (item.rotation ?? 0) * Math.PI / 180;
      const c = Math.abs(Math.cos(angle)), s = Math.abs(Math.sin(angle));
      const x = item.x ?? 0, y = item.y ?? 0;
      const halfWidth = (item.width * c + item.height * s) / 2;
      const halfHeight = (item.width * s + item.height * c) / 2;
      const row = 'row' in item && item.row ? 25 : 0;
      left = Math.min(left, x - halfWidth - row);
      top = Math.min(top, y - halfHeight - row);
      right = Math.max(right, x + halfWidth + row);
      bottom = Math.max(bottom, y + halfHeight + row);
    }
    const width = Math.max(100, right - left + 16);
    const height = Math.max(80, bottom - top + 16);
    if (width >= plan.width * 0.9 && height >= plan.height * 0.9) return full;
    const minWidth = Math.min(480, Math.ceil(width * 40 / Math.min(...this.seats().map(s => s.width))));
    return { box: [(left + right - width) / 2, (top + bottom - height) / 2, width, height].join(' '), minWidth };
  });

  labelSize(seat: Layout['resources'][number], marked: boolean) {
    return Math.min(24, seat.height * 0.65, (seat.width - 4) / (0.65 * seat.label.length + (marked ? 1.4 : 0)));
  }
  zoom = 1;
  readonly Math = Math;
  objects = objects;
  words: Record<string, string> = {
    online: 'Только онлайн',
    counter: 'Только через кассу',
    free: 'Свободно',
    held: 'Удерживается',
    booked: 'Занято',
    occupied: 'Занято',
    blocked: 'Закрыто',
  };
  transform(r: { x?: number; y?: number; rotation?: number }) {
    return 'translate(' + (r.x ?? 0) + ' ' + (r.y ?? 0) + ') rotate(' + (r.rotation || 0) + ')';
  }
  position(e: MouseEvent) {
    const m = (e.currentTarget as SVGSVGElement).getScreenCTM();
    if (!m) return;
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
    this.place.emit({ x: Math.round(p.x), y: Math.round(p.y) });
  }
}
