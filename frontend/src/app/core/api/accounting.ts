import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../environments/environment';
import { AdminAuth } from '../admin-auth.service';
import type { SnapshotInput } from './contract';
import { compact } from './staff';
import { toApiError } from './http-booking-api';

function csvName(disposition: string, fallback: string) {
  const encoded = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition);
  const plain = /filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(disposition);
  let name = plain?.[1] ?? plain?.[2] ?? '';
  if (encoded) {
    try {
      name = decodeURIComponent(encoded[1]);
    } catch {
      /* Use the plain filename instead. */
    }
  }
  name = name.trim();
  return /^[^\\/]+\.csv$/i.test(name) ? name : fallback;
}

@Injectable({ providedIn: 'root' })
export class Accounting {
  private http = inject(HttpClient);
  private auth = inject(AdminAuth);

  async csv(filter: SnapshotInput) {
    const token = this.auth.token;
    if (!token) throw new Error('Войдите заново');
    const response = await firstValueFrom(
      this.http.get(environment.apiBaseUrl + '/admin/reports/accounting.csv', {
        headers: { Authorization: 'Bearer ' + token },
        params: compact(filter),
        cache: 'no-store',
        observe: 'response',
        responseType: 'blob',
        timeout: 60000,
      }),
    ).catch((e: HttpErrorResponse) => {
      if (e.status === 413)
        throw new Error(
          'Выгрузка превышает 50 000 строк или 16 МиБ. Сократите период или выберите отделение.',
        );
      throw new Error(toApiError(e).message);
    });
    if (this.auth.token !== token) throw new Error('Сессия изменена');
    const type = response.headers.get('Content-Type') || response.body?.type || '';
    if (response.status !== 200 || !response.body || !/^text\/csv(?:;|$)/i.test(type))
      throw new Error('Сервер не вернул CSV. Повторите выгрузку.');
    const name = csvName(
      response.headers.get('Content-Disposition') || '',
      `accounting-${filter.from}-${filter.to}.csv`,
    );
    return { blob: response.body, name };
  }
}
