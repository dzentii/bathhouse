import { Component, DestroyRef, inject, signal } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { SiteHeader } from '../shared/site-header';
import { SiteFooter } from '../shared/site-footer';
import { VisitorSession } from '../core/api/contract';
import { VisitorAction, VisitorStatus, passwordValid, phoneNumber, phonePattern, uuid } from './visitor-api';
import { VisitorCode } from './code';

@Component({
  imports: [RouterLink, FormsModule, SiteHeader, SiteFooter, VisitorCode, VisitorStatus],
  providers: [VisitorAction],
  templateUrl: './access.html',
  styles:
    'main{max-width:660px;margin:40px auto} h1{font:600 clamp(32px,5vw,46px) var(--serif);margin:0} code{user-select:all;overflow-wrap:anywhere}',
})
export class AccessPage {
  private readonly router = inject(Router);
  private readonly target = inject(ActivatedRoute).snapshot.queryParamMap.get('returnUrl');
  readonly next = ['/order', '/cabinet/profile'].includes(this.target || '') ? this.target! : '/cabinet';
  readonly action = inject(VisitorAction);
  readonly modes = ['login', 'register', 'reset', 'restore'] as const;
  readonly titles = {
    login: 'Войти',
    register: 'Зарегистрироваться',
    reset: 'Сбросить пароль',
    restore: 'Вернуть доступ',
  };
  readonly names = {
    login: 'Вход',
    register: 'Регистрация',
    reset: 'Забыл пароль',
    restore: 'Нет доступа к номеру',
  };
  mode: (typeof this.modes)[number] = 'login';
  phone = '';
  password = '';
  recovery = '';
  id = '';
  readonly backup = signal<{ id: string; key: string } | null>(null);
  readonly uuid = uuid;
  readonly phonePattern = phonePattern;
  readonly normalize = phoneNumber;
  readonly passwordValid = passwordValid;
  constructor() {
    const sub = this.action.api.state.ended.subscribe(() => {
      this.backup.set(null);
      this.switch('login');
      this.phone = '';
    });
    inject(DestroyRef).onDestroy(() => sub.unsubscribe());
  }
  switch(mode: typeof this.mode) {
    this.action.reset();
    this.mode = mode;
    this.password = this.recovery = this.id = '';
  }
  valid() {
    return (
      passwordValid(this.password) &&
      (this.mode !== 'reset' || !!this.recovery.trim()) &&
      (this.mode !== 'restore' || uuid.test(this.id.trim()))
    );
  }
  submit(code: VisitorCode) {
    if (!this.valid() || !code.proof()) return;
    const phone = phoneNumber(this.phone);
    return this.action.send<VisitorSession>(
      'visitor/' + this.mode,
      {
        proof: code.proof(),
        password: this.password,
        ...(this.mode === 'reset' ? { recovery_key: this.recovery.trim() } : {}),
        ...(this.mode === 'restore' ? { visitor_id: this.id.trim() } : {}),
      },
      (session) => {
        this.password = this.recovery = '';
        this.action.api.state.start(session, phone);
        if (session.recovery_key) this.backup.set({ id: session.id, key: session.recovery_key });
        else this.finish();
      },
      {
        public: true,
        failed: (status) => {
          if ([401, 409].includes(status)) code.clear();
        },
      },
    );
  }
  finish() {
    this.backup.set(null);
    void this.router.navigateByUrl(this.next, { replaceUrl: true });
  }
}
