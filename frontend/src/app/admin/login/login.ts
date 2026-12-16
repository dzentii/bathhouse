import { Component, DestroyRef, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { AdminAuth } from '../../core/admin-auth.service';
import { BookingApi } from '../../core/api/booking-api';
import { asApiError } from '../../core/format';
import { recoveryError } from '../../core/staff-password';
import { Notice } from '../../shared/notice';

@Component({
  selector: 'app-admin-login',
  imports: [FormsModule, Notice],
  templateUrl: './login.html',
  styleUrl: './login.scss',
})
export class AdminLoginPage {
  private auth = inject(AdminAuth);
  private router = inject(Router);
  private readonly life = inject(DestroyRef);
  readonly api = inject(BookingApi);
  readonly expired = input<string | undefined>();
  login = '';
  password = '';
  newPassword = '';
  repeat = '';
  readonly recovering = signal(false);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);

  constructor() {
    this.life.onDestroy(() => this.clear());
  }

  clear() {
    this.password = this.newPassword = this.repeat = '';
    this.recovering.set(false);
    this.error.set(null);
  }

  cancel() {
    this.clear();
    this.login = '';
  }

  submit(): void {
    if (this.busy()) return;
    if (!this.login.trim() || !this.password) {
      this.error.set('Введите логин и пароль');
      return;
    }
    const recovering = this.recovering();
    const validation = recovering && recoveryError(this.password, this.newPassword, this.repeat);
    if (validation) {
      this.error.set(validation);
      return;
    }
    this.busy.set(true);
    this.error.set(null);
    this.auth
      .login(this.login.trim(), this.password, recovering ? this.newPassword : undefined)
      .pipe(takeUntilDestroyed(this.life))
      .subscribe({
        next: (ok) => {
          this.cancel();
          this.busy.set(false);
          if (ok) void this.router.navigate(['/admin', this.auth.home()]);
          else this.error.set('Не удалось подтвердить доступ. Войдите заново.');
        },
        error: (e: unknown) => {
          this.busy.set(false);
          const err = asApiError(e);
          if (err.code === 'password_change_required' || (recovering && err.code === 'validation')) {
            this.recovering.set(true);
            this.newPassword = this.repeat = '';
            if (recovering) this.error.set('Проверьте личный пароль и повторите ввод.');
            return;
          }
          this.clear();
          if (err.code === 'unauthorized' || err.code === 'validation') {
            this.error.set('Неверный логин или пароль. Возможно, временный пароль больше не действует.');
          } else if (err.code === 'forbidden') {
            this.error.set('Вход запрещён. Обратитесь к владельцу.');
          } else if (recovering && (err.code === 'network' || err.code === 'unknown')) {
            this.error.set('Не удалось получить подтверждение смены пароля. Попробуйте обычный вход с личным паролем.');
          } else {
            this.error.set(err.message);
          }
        },
      });
  }
}
