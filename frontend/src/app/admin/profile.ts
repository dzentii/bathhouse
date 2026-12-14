import { Component } from '@angular/core';
import { Workspace, controls } from './workspace';
import { roles } from '../core/admin-auth.service';
import { OwnSession } from '../core/api/contract';
@Component({ imports: controls, templateUrl: './profile.html' })
export class Page extends Workspace {
  oldPassword = '';
  password = '';
  rows: OwnSession[] = [];
  roles = roles;
  constructor() {
    super();
    this.refresh();
  }
  async sessions() {
    this.rows = await this.api.all<OwnSession>('sessions');
  }
  override refresh() {
    this.run(() => this.sessions());
  }
  end(s: OwnSession) {
    if (s.current || s.id === this.auth.session()?.profile?.session_id) {
      this.auth.logout();
      return;
    }
    this.run(async () => {
      await this.api.send('sessions/' + s.id, undefined, 'DELETE');
      await this.sessions();
    });
  }
  save() {
    this.run(async () => {
      await this.api.send('me/password', { current_password: this.oldPassword, new_password: this.password }, 'PUT');
      this.oldPassword = '';
      this.password = '';
      this.note.set('Пароль изменён');
      await this.sessions();
    });
  }
}
