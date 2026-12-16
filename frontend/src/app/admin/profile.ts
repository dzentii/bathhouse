import { Component } from '@angular/core';
import { Workspace, controls } from './workspace';
import { roles } from '../core/admin-auth.service';
import { validStaffPassword } from '../core/staff-password';
import { uuidv4 } from '../core/format';
import { OwnSession } from '../core/api/contract';
import { accessLabel, accessState, effectiveBaths } from '../core/staff-access';
@Component({ imports: controls, templateUrl: './profile.html' })
export class Page extends Workspace {
  oldPassword = '';
  password = '';
  rows: OwnSession[] = [];
  roles = roles;
  readonly access = accessLabel;
  readonly state = accessState;
  readonly effective = effectiveBaths;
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
    if (!validStaffPassword(this.password) || this.password === this.oldPassword) {
      this.error.set('Введите новый пароль длиной от 12 до 72 байт UTF-8, отличный от прежнего.');
      return;
    }
    this.run(async () => {
      try {
        await this.api.send(
          'me/password',
          { current_password: this.oldPassword, new_password: this.password },
          'PUT',
          {},
          false,
          uuidv4(),
        );
      } finally {
        this.oldPassword = this.password = '';
      }
      this.note.set('Пароль изменён');
      await this.sessions();
    });
  }
}
