import { Injectable, inject, signal } from '@angular/core';
import { VisitorState } from './visitor-session';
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
  readonly visitor = inject(VisitorState);
  readonly draft = signal<Draft | null>(this.readDraft());
  private readonly owned = signal(read<string[]>(() => sessionStorage, 'sb-visitor:orders') ?? []);
  constructor() {
    // Migrate existing guest purchases once, without leaving credentials in persistent storage.
    const old = read<Record<string, string>>(() => localStorage, TOKENS);
    if (old) {
      write(() => sessionStorage, TOKENS, { ...old, ...read<object>(() => sessionStorage, TOKENS) });
      try { localStorage.removeItem(TOKENS); } catch {}
    }
    this.visitor.ended.subscribe(() => {
      this.owned.set([]);
      this.claimed.set(new Map());
      this.draft.set(null);
    });
  }
  useVisitor(id: string) {
    if (!this.visitor.token || this.owned().includes(id)) return;
    this.owned.update(ids => [...ids, id]);
    write(() => sessionStorage, 'sb-visitor:orders', this.owned());
  }
  isVisitorOrder(id: string) { return this.owned().includes(id); }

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
  saveAccess(orderId: string, token: string, number?: string): void {
    if (!token || token === this.visitor.token) return;
    const all = read<Record<string, string>>(() => sessionStorage, TOKENS) ?? {};
    all[orderId] = token;
    if (number) write(() => sessionStorage, 'sb-number:' + orderId, number);
    write(() => sessionStorage, TOKENS, all);
  }

  orderNumber(id: string) {
    return read<string>(() => sessionStorage, 'sb-number:' + id);
  }

  savedOrders(): string[] {
    const saved = read<Record<string, string>>(() => sessionStorage, TOKENS);
    return Object.keys(saved ?? {}).filter(id => /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)).reverse();
  }

  access(orderId: string): string | null {
    if (this.isVisitorOrder(orderId)) return this.visitor.token || null;
    return this.guestAccess(orderId);
  }
  guestAccess(orderId: string): string | null {
    if (/^\d+$/.test(orderId)) {
      const key = this.savedOrders().find(id => this.orderNumber(id) === orderId);
      if (!key) return null;
      orderId = key;
    }
    return this.claimed().get(orderId)
      ?? read<string>(() => sessionStorage, 'sb-claimed:' + orderId)
      ?? (read<Record<string, string>>(() => sessionStorage, TOKENS) ?? {})[orderId]
      ?? null;
  }
}
