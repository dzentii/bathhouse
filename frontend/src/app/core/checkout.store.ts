import { Injectable, signal } from '@angular/core';
import { Buyer, Guests, Selection } from './models';
import { restoreSelection } from './format';

const KEY = 'sb-checkout-v2';
const TOKENS = 'sb-order-access';

interface Draft { selection: Selection; guests: Guests; buyer: Buyer }

function read<T>(storage: () => Storage, key: string): T | null {
  try { const raw = storage().getItem(key); return raw ? (JSON.parse(raw) as T) : null; } catch { return null; }
}
function write(storage: () => Storage, key: string, value: unknown): void {
  try { storage().setItem(key, JSON.stringify(value)); } catch { /* хранилище недоступно — работаем в памяти */ }
}

/**
 * Предварительный выбор посетителя (не удержание!) и секреты доступа к своим оформлениям.
 * Хранится только в этой вкладке/браузере.
 */
@Injectable({ providedIn: 'root' })
export class CheckoutStore {
  readonly draft = signal<Draft | null>(this.readDraft());

  private readDraft(): Draft | null {
    const saved = read<Draft>(() => sessionStorage, KEY);
    return saved ? { ...saved, selection: restoreSelection(saved.selection) } : null;
  }

  setSelection(selection: Selection, guests?: Partial<Guests>): void {
    const prev = this.draft();
    const baseGuests: Guests = selection.kind === 'session'
      ? { adults: selection.seats.length, children: [] }
      : { adults: 2, children: [] };
    const next: Draft = { selection, guests: { ...baseGuests, ...guests }, buyer: prev?.buyer ?? { name: '', phone: '' } };
    this.draft.set(next);
    write(() => sessionStorage, KEY, next);
  }

  update(patch: Partial<Draft>): void {
    const d = this.draft();
    if (!d) return;
    const next = { ...d, ...patch };
    this.draft.set(next);
    write(() => sessionStorage, KEY, next);
  }

  /** Секрет доступа к оформлению хранится локально: номер заказа сам по себе доступа не даёт. */
  private readonly claimed = signal(new Map<string, string>());
  saveClaim(id: string, token: string): void {
    write(() => sessionStorage, 'sb-claimed:' + id, token);
    this.claimed.update((items) => new Map(items).set(id, token));
  }
  saveAccess(orderId: string, token: string): void {
    const all = read<Record<string, string>>(() => localStorage, TOKENS) ?? {};
    all[orderId] = token;
    write(() => localStorage, TOKENS, all);
  }

  savedOrders(): string[] {
    const saved = read<Record<string, string>>(() => localStorage, TOKENS);
    return Object.keys(saved ?? {}).filter(id => /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)).reverse();
  }

  access(orderId: string): string | null {
    return this.claimed().get(orderId)
      ?? read<string>(() => sessionStorage, 'sb-claimed:' + orderId)
      ?? (read<Record<string, string>>(() => localStorage, TOKENS) ?? {})[orderId]
      ?? null;
  }
}
