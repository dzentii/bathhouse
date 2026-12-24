import { Component, DestroyRef, Injectable, computed, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { VisitorAction, VisitorStatus, phoneNumber, phonePattern, orderNumber } from './visitor-api';
import { VisitorState } from '../core/visitor-session';

type Purpose = 'login' | 'register' | 'reset' | 'restore' | 'old' | 'new' | 'close' | 'claim';
type Challenge = { id: string; scope: string; until: number; proof?: string };

@Injectable({ providedIn: 'root' })
export class CodeLimits {
  private readonly phones = new Map<string, { sent: number[]; errors: number; blocked: number }>();
  private readonly revision = signal(0);
  constructor() {
    inject(VisitorState).ended.subscribe(() => this.phones.clear());
  }
  for(phone: string) {
    if (!this.phones.has(phone)) this.phones.set(phone, { sent: [], errors: 0, blocked: 0 });
    return this.phones.get(phone)!;
  }
  wait(phone: string, now: number) {
    this.revision();
    const { sent, blocked } = this.for(phone);
    return Math.max(
      0,
      blocked - now,
      (sent.at(-1) ?? 0) + 60000 - now,
      (sent.at(-5) ?? 0) + 900000 - now,
    );
  }
  sent(phone: string, at: number) {
    const stats = this.for(phone);
    stats.sent = [...stats.sent.slice(-4), at];
    stats.errors = 0;
    this.revision.update((n) => n + 1);
  }
}

@Component({
  selector: 'visitor-code',
  imports: [FormsModule, VisitorStatus],
  providers: [VisitorAction],
  templateUrl: './code.html',
  styles: ':host{display:grid;gap:10px;min-width:0}',
})
export class VisitorCode {
  readonly purpose = input.required<Purpose>();
  readonly phone = input.required<string>();
  readonly orderId = input('');
  readonly disabled = input(false);
  readonly action = inject(VisitorAction);
  private readonly limits = inject(CodeLimits);
  readonly now = signal(Date.now());
  readonly challenge = signal<Challenge | null>(null);
  readonly number = computed(() => phoneNumber(this.phone()));
  readonly scope = computed(() => [this.number(), this.purpose(), this.orderId()].join(':'));
  readonly active = computed(() => {
    const c = this.challenge();
    return c && c.scope === this.scope() ? c : null;
  });
  readonly remaining = computed(() =>
    Math.max(0, Math.ceil(((this.active()?.until || 0) - this.now()) / 1000)),
  );
  readonly proof = computed(() => (this.remaining() ? this.active()?.proof || '' : ''));
  readonly valid = computed(
    () =>
      phonePattern.test(this.number()) && (this.purpose() !== 'claim' || orderNumber.test(this.orderId())),
  );
  readonly wait = computed(() =>
    this.valid() ? Math.ceil(this.limits.wait(this.number(), this.now()) / 1000) : 0,
  );
  readonly digits = /^\d{6}$/;
  code = '';
  constructor() {
    const timer = setInterval(() => this.now.set(Date.now()), 500);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }
  clear() {
    this.challenge.set(null);
    this.code = '';
    this.action.reset();
  }
  send() {
    if (!this.valid() || this.wait() || this.disabled() || this.action.locked()) return;
    const purpose = this.purpose(),
      phone = this.number(),
      scope = this.scope(),
      sent = Date.now();
    this.clear();
    return this.action.send<{ challenge_id: string }>(
      'visitor/codes',
      {
        phone,
        purpose,
        ...(purpose === 'claim' ? { order_id: this.orderId() } : {}),
      },
      ({ challenge_id }) => {
        this.limits.sent(phone, sent);
        this.challenge.set({ scope, id: challenge_id, until: sent + 180000 });
        this.now.set(Date.now());
      },
      { public: ['login', 'register', 'restore', 'reset'].includes(purpose) },
    );
  }
  verify() {
    const c = this.active();
    if (
      this.action.locked() ||
      !c ||
      !this.remaining() ||
      c.proof ||
      !this.digits.test(this.code) ||
      this.disabled()
    )
      return;
    const start = Date.now(),
      stats = this.limits.for(this.number());
    return this.action.send<{ proof: string }>(
      'visitor/verify',
      { challenge_id: c.id, code: this.code },
      ({ proof }) => {
        stats.errors = 0;
        this.code = '';
        this.challenge.set({ ...c, proof, until: start + 180000 });
      },
      {
        public: true,
        failed: (status) => {
          this.code = '';
          if (status === 401 && ++stats.errors >= 5) {
            stats.errors = 0;
            stats.blocked = Date.now() + 900000;
            this.challenge.set(null);
            this.action.message.set('После пяти ошибок проверка заблокирована на 15 минут.');
          }
        },
      },
    );
  }
}
