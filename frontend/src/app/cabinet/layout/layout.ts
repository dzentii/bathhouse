import { Component, HostListener, inject } from '@angular/core';
import { BookingApi } from '../../core/api/booking-api';
import { VisitorAction, VisitorStatus, failure } from '../visitor-api';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { CustomerAuth } from '../../core/customer-auth.service';
import { SiteHeader } from '../../shared/site-header';
import { SiteFooter } from '../../shared/site-footer';

@Component({
  selector: 'app-cabinet-layout',
  imports: [RouterLink, RouterLinkActive, RouterOutlet, SiteHeader, SiteFooter, VisitorStatus],
  providers: [VisitorAction],
  templateUrl: './layout.html',
  styleUrl: './layout.scss',
})
export class CabinetLayout {
  readonly auth = inject(CustomerAuth);
  readonly demo = inject(BookingApi).isDemo;
  readonly action = inject(VisitorAction);
  constructor() { if (!this.demo) void this.refresh(); }
  @HostListener('document:visibilitychange')
  async refresh() {
    if (this.demo || document.hidden || !this.auth.token || this.action.locked()) return;
    try { await this.action.api.me(); this.action.message.set(''); }
    catch (e) { this.action.message.set(failure(e)); }
  }
  async logout() {
    if (this.demo) return this.auth.logout();
    const api = this.action.api;
    try {
      if (!api.state.current()?.session) await api.me();
      const session_id = api.state.current()?.session;
      if (session_id) await this.action.send('visitor/revoke', { session_id }, () => api.state.logout());
    } catch (e) { this.action.message.set(failure(e)); }
  }
}
