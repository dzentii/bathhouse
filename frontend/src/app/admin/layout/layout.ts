import { Component, inject, HostListener, computed } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { AdminAuth, sections } from '../../core/admin-auth.service';
import { BookingApi } from '../../core/api/booking-api';

@Component({
  selector: 'app-admin-layout',
  imports: [RouterLink, RouterLinkActive, RouterOutlet],
  templateUrl: './layout.html',
  styleUrl: './layout.scss',
})
export class AdminLayout {
  readonly auth = inject(AdminAuth);
  readonly api = inject(BookingApi);
  readonly links = computed(() =>
    sections.filter(([p]) => this.auth.can(p)).map(([p, label]) => ({ path: '/admin/' + p, label })),
  );
  @HostListener('document:visibilitychange') refresh() {
    if (!document.hidden) this.auth.validate(true).subscribe({ error: () => {} });
  }
}
