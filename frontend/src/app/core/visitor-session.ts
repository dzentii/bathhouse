import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { Subject } from 'rxjs';
import type { VisitorProfile, VisitorSession } from './api/contract';
import { uuidv4 } from './format';
import { clearClaims } from './claim';

const KEY = 'sb-visitor';
const CHANGE = 'sb-visitor-changed';
type Account = { id: string; token: string; expires: number; session?: string; name: string; phone: string };

@Injectable({ providedIn: 'root' })
export class VisitorState {
  private readonly router = inject(Router);
  private timer?: ReturnType<typeof setTimeout>;
  private readonly account = signal<Account | null>(null);
  readonly current = this.account.asReadonly();
  readonly ended = new Subject<void>();

  constructor() {
    try {
      const account = JSON.parse(sessionStorage.getItem(KEY) || 'null') as Account | null;
      if (account?.token && account.expires > Date.now()) this.save(account);
      else if (account) this.clear();
    } catch {
      this.clear();
    }
    const changed = (event: StorageEvent) => {
      if (event.key === CHANGE && this.current()) this.clear(true);
    };
    window.addEventListener('storage', changed);
    inject(DestroyRef).onDestroy(() => {
      window.removeEventListener('storage', changed);
      clearTimeout(this.timer);
    });
  }

  get token() {
    return this.current()?.token || '';
  }

  private save(value: Account) {
    this.account.set(value);
    try {
      sessionStorage.setItem(KEY, JSON.stringify(value));
    } catch {}
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.clear(true), Math.max(0, value.expires - Date.now()));
  }

  start({ id, token }: VisitorSession, phone: string) {
    if (this.current()) this.clear();
    this.broadcast();
    this.save({ id, token, phone, name: '', expires: Date.now() + 86400000 });
  }

  update(me: VisitorProfile) {
    const current = this.current();
    const session = me.sessions.find((s) => s.current);
    if (!current || current.id !== me.id || !session) return;
    this.save({
      ...current,
      session: session.id,
      name: me.name,
      phone: me.phone,
      expires: Date.parse(session.expires_at),
    });
  }

  private broadcast() {
    // Only invalidate other tabs. Never transfer tokens or profile fields between them.
    try {
      localStorage.setItem(CHANGE, uuidv4());
    } catch {}
  }

  logout() {
    this.broadcast();
    this.clear(true);
  }

  clear(redirect = false) {
    clearTimeout(this.timer);
    this.account.set(null);
    clearClaims();
    this.ended.next();
    try {
      sessionStorage.removeItem(KEY);
      for (const key of Object.keys(sessionStorage)) {
        if (
          /^sb-(visitor:|payment:|claimed:|draft-operation$|checkout-v2$|price-changes$|order-access$)/.test(
            key,
          )
        )
          sessionStorage.removeItem(key);
      }
    } catch {}
    if (redirect && /^\/(cabinet|order|my-orders|payment|result|ticket)(\/|\?|$)/.test(this.router.url))
      void this.router.navigateByUrl('/cabinet/login', { replaceUrl: true });
  }
}
