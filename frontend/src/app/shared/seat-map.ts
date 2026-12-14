import { Component, input, output } from '@angular/core';
import { Layout } from '../core/api/contract';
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
        [attr.viewBox]="'0 0 ' + plan().width + ' ' + plan().height"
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
            <text y="6">{{ e.label || objects[e.kind] }}</text>
          </g>
        }
        @for (s of plan().resources; track $index) {
          @let label = s.label;@let on = selected().includes(label);@let free = !state() || state()![label] === 'free';
          <g
            [class.picked]="on"
            [class.closed]="!free"
            [class.counter]="state()?.[label] === 'counter'"
            [attr.aria-label]="'Место ' + label + ', ' + words[state()?.[label] || 'free']"
            [class.conflict]="conflicts().includes(label)"
            [attr.transform]="transform(s)"
            (click)="$event.stopPropagation(); free && choose.emit(label)"
          >
            <rect
              [attr.x]="-s.width / 2"
              [attr.y]="-s.height / 2"
              [attr.width]="s.width"
              [attr.height]="s.height"
              rx="6"
            />
            <text y="6">{{ on ? '✓ ' : free ? '' : state()?.[label] === 'counter' ? 'К ' : '× ' }}{{ label }}</text>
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
          @for (r of plan().resources; track r.id) {
            <button
              type="button"
              class="chip"
              [class.on]="selected().includes(r.label)"
              [disabled]="!!state() && state()![r.label] !== 'free'"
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
      min-width: 480px;
      display: block;
    }
    g {
      cursor: pointer;
    }
    rect {
      stroke: #2f5d4a;
      stroke-width: 2;
      fill: white;
    }
    text {
      font: 18px sans-serif;
      text-anchor: middle;
      fill: #1f2a25;
    }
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
  list = input(true);
  choose = output<string>();
  object = output<number>();
  place = output<{ x: number; y: number }>();
  zoom = 1;
  objects = objects;
  words: Record<string, string> = {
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
