import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { VisitorProfile, VisitorSession } from '../core/api/contract';
import { dateTimeEkb } from '../core/format';
import {
  VisitorAction,
  VisitorStatus,
  passwordValid,
  phoneNumber,
  phonePattern,
  failure,
} from './visitor-api';
import { VisitorCode } from './code';

@Component({
  imports: [FormsModule, VisitorCode, VisitorStatus],
  providers: [VisitorAction],
  templateUrl: './profile-page.html',
  styles: `
    h1 {
      margin: 0;
      font: 600 clamp(28px, 4vw, 40px) var(--serif);
    }
    .work section,
    .work details {
      border-radius: 14px;
    }
    .work .work-row {
      align-items: center;
      justify-content: space-between;
    }
    .work label {
      flex: 1;
    }
    .work .danger {
      color: #892817;
      border-color: #892817;
    }
    code {
      user-select: all;
      display: block;
      margin-top: 8px;
    }
    .work button {
      border-radius: 8px;
    }
  `,
})
export class ProfilePage {
  readonly action = inject(VisitorAction);
  readonly api = this.action.api;
  readonly profile = signal<VisitorProfile | null>(null);
  readonly notice = signal('');
  readonly date = dateTimeEkb;
  readonly passwordValid = passwordValid;
  name = '';
  phone = '';
  password = '';
  readonly flow = signal<'phone' | 'close' | ''>('');
  constructor() {
    void this.load();
  }
  async load() {
    try {
      const data = await this.api.me();
      this.name = data.name || '';
      this.profile.set(data);
      this.action.message.set('');
    } catch (e) {
      this.action.message.set(failure(e));
    }
  }
  get validName() {
    return !!this.name.trim() && [...this.name.trim()].length <= 100;
  }
  get validPhone() {
    return (
      phonePattern.test(phoneNumber(this.phone)) &&
      phoneNumber(this.phone) !== this.profile()?.phone
    );
  }
  change(mode: 'phone' | 'close' | '') {
    this.password = this.phone = '';
    this.flow.set(mode);
    this.notice.set('');
    this.action.reset();
  }
  save() {
    if (!this.validName) return;
    this.notice.set('');
    return this.action.send(
      'visitor/profile',
      { name: this.name.trim() },
      async () => {
        await this.load();
        this.notice.set('Имя сохранено.');
      },
      {
        failed: (s) => {
          if (s === 409) void this.load();
        },
      },
    );
  }
  revoke(session?: VisitorProfile['sessions'][number]) {
    if (!session && !confirm('Завершить все сеансы, включая текущий?')) return;
    return this.action.send(
      'visitor/revoke',
      session ? { session_id: session.id } : {},
      async () => {
        if (!session || session.current) this.api.state.logout();
        else await this.load();
      },
      {
        failed: (s) => {
          if (s === 409 || s === 404) void this.load();
        },
      },
    );
  }
  confirm(current: VisitorCode, next?: VisitorCode) {
    const proof = next ? next.proof() : current.proof(),
      phone = phoneNumber(this.phone);
    if (!current.proof() || !proof || !passwordValid(this.password) || (next && !this.validPhone))
      return;
    if (
      !next &&
      !confirm(
        'Закрыть аккаунт и потерять доступ к покупкам через кабинет? Покупки не отменятся, деньги не вернутся.',
      )
    )
      return;
    return this.action.send<VisitorSession>(
      next ? 'visitor/phone' : 'visitor/close',
      {
        proof,
        password: this.password,
        ...(next ? { old_proof: current.proof() } : {}),
      },
      async (session) => {
        if (!next) return this.api.state.logout();
        this.api.state.start(session, phone);
        this.change('');
        this.profile.set(null);
        await this.load();
        this.notice.set('Телефон изменён. Вы вошли с новым номером.');
      },
      {
        failed: (s) => {
          if ([401, 409].includes(s)) {
            current.clear();
            next?.clear();
          }
          if (s === 409) void this.load();
        },
      },
    );
  }
}
