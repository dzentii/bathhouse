import { Component, computed, inject, signal } from '@angular/core';
import { rxResource } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { AdminAuth } from '../../core/admin-auth.service';
import { BookingApi } from '../../core/api/booking-api';
import { ADMIN_BANYA_PAGE_SIZE } from '../../core/models';
import { LoadError } from '../../shared/load-error';
import { adminErrorHandler } from '../admin-common';

@Component({
  selector: 'app-admin-banyas',
  imports: [RouterLink, LoadError],
  templateUrl: './baths.html',
  styleUrl: './baths.scss',
})
export class AdminBanyasPage {
  private readonly api = inject(BookingApi);
  readonly auth = inject(AdminAuth);
  readonly err = adminErrorHandler();
  readonly demo = this.api.isDemo;
  private readonly offset = signal(0);
  readonly page = computed(() => this.offset() / ADMIN_BANYA_PAGE_SIZE + 1);
  readonly banyas = rxResource({
    params: () => this.demo ? undefined : { offset: this.offset(), employee: this.auth.employee() },
    stream: ({ params }) => this.api.adminBanyas(this.auth.token, params.offset),
  });

  changePage(direction: -1 | 1): void {
    if (this.banyas.isLoading()) return;
    if (direction === 1 && (!this.banyas.hasValue() || !this.banyas.value().hasNext)) return;
    this.offset.update((offset) => Math.max(0, offset + direction * ADMIN_BANYA_PAGE_SIZE));
  }
}
