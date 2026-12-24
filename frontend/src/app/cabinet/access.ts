import { Component, DestroyRef, inject } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { SiteHeader } from '../shared/site-header';
import { SiteFooter } from '../shared/site-footer';
import { VisitorSession } from '../core/api/contract';
import {
  VisitorAction,
  VisitorStatus,
  passwordValid,
  phoneNumber,
  phonePattern,
  orderNumber,
  profileNumber,
} from './visitor-api';
import { VisitorCode } from './code';

@Component({
  imports: [RouterLink, FormsModule, SiteHeader, SiteFooter, VisitorCode, VisitorStatus],
  providers: [VisitorAction],
  templateUrl: './access.html',
  styles:
    'main{max-width:530px;margin:36px auto}section{border-radius:16px}section button.primary{width:100%}section .work-row{justify-content:space-between}main>a{text-align:center;color:var(--green-dark)} h1{font:600 clamp(32px,5vw,46px) var(--serif);margin:0} visitor-code[hidden]{display:none!important}',
})
export class AccessPage {
  private readonly router = inject(Router);
  private readonly target = inject(ActivatedRoute).snapshot.queryParamMap.get('returnUrl');
  readonly next = this.destination();
  private destination() {
    if (this.target === '/order' || this.target === '/cabinet/profile') return this.target;
    if (!this.target?.startsWith('/cabinet?')) return '/cabinet';
    const query = new URLSearchParams(this.target.slice('/cabinet?'.length));
    const id = query.get('order_id');
    const params = new URLSearchParams();
    if (query.get('tab') === 'tickets') params.set('tab', 'tickets');
    if (id && orderNumber.test(id)) params.set('order_id', id);
    return params.size ? '/cabinet?' + params : '/cabinet';
  }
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
    reset: 'Забыли пароль?',
    restore: 'Нет доступа к номеру',
  };
  mode: (typeof this.modes)[number] = 'login';
  phone = '';
  password = '';
  id = '';
  readonly profileNumber = profileNumber;
  readonly phonePattern = phonePattern;
  readonly normalize = phoneNumber;
  readonly passwordValid = passwordValid;
  constructor() {
    const sub = this.action.api.state.ended.subscribe(() => {
      this.switch('login');
      this.phone = '';
    });
    inject(DestroyRef).onDestroy(() => sub.unsubscribe());
  }
  switch(mode: typeof this.mode) {
    this.action.reset();
    this.mode = mode;
    this.password = this.id = '';
  }
  valid() {
    return (
      phonePattern.test(phoneNumber(this.phone)) &&
      (this.mode === 'login' ? !!this.password : passwordValid(this.password)) &&
      (this.mode !== 'restore' || profileNumber.test(this.id.trim()))
    );
  }
  submit(code: VisitorCode) {
    if (this.action.locked() || !this.valid() || (this.mode !== 'login' && !code.proof())) return;
    const phone = phoneNumber(this.phone);
    return this.action.send<VisitorSession>(
      'visitor/' + this.mode,
      {
        ...(this.mode === 'login' ? { phone } : { proof: code.proof() }),
        password: this.password,
        ...(this.mode === 'restore' ? { visitor_id: this.id.trim() } : {}),
      },
      (session) => {
        this.password = '';
        this.action.api.state.start(session, phone);
        this.finish();
      },
      {
        public: true,
        failed: (status) => {
          if ([401, 409].includes(status)) code.clear();
          if (this.mode === 'login' && [400, 401].includes(status))
            this.action.message.set('Проверьте телефон и пароль.');
          if (this.mode === 'reset' && status === 401)
            this.action.message.set(
              'Не удалось сбросить пароль. Проверьте номер и запросите новый код.',
            );
          if (this.mode === 'register' && status === 409)
            this.action.message.set('Номер уже используется. Попробуйте войти.');
        },
      },
    );
  }
  finish() {
    void this.router.navigateByUrl(this.next, { replaceUrl: true });
  }
}
