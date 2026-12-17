import { Component } from '@angular/core';
import { Workspace, controls } from './workspace';
import { phoneNumber, phonePattern, uuid } from '../cabinet/visitor-api';

@Component({
 imports:[...controls],
 template:`
 <div class="work">
  <h1 class="admin-h1">Восстановление доступа посетителя</h1>
  <section>
   <p>Проверьте личность посетителя. После одобрения у него будет 10 минут для входа с действующим паролем и кодом нового номера.</p>
   <label>Идентификатор посетителя<input [(ngModel)]="id" [attr.aria-invalid]="!!id&&!uuid.test(id.trim())" [disabled]="busy()"></label>
   <label>Новый телефон<input type="tel" placeholder="+7 999 123-45-67" [(ngModel)]="phone" [attr.aria-invalid]="!!phone&&!validPhone" [disabled]="busy()"></label>
   <label>Причина · от 10 до 500 символов, без реквизитов документов
     <textarea [(ngModel)]="reason" [disabled]="busy()" [attr.aria-invalid]="!!reason&&!validReason"></textarea>
   </label>
   <small>Размер текста {{bytes}} из 500 байт UTF-8</small>
   <label><input type="checkbox" [(ngModel)]="verified" [disabled]="busy()">Я проверил личность посетителя и новый номер</label>
   <button class="primary" [disabled]="busy()||!valid" (click)="approve()">Одобрить смену номера</button>
   <work-status [page]="this"/>
  </section>
 </div>`
})
export class Page extends Workspace {
 readonly uuid=uuid;
 id='';phone='';reason='';verified=false;
 get validPhone(){return phonePattern.test(phoneNumber(this.phone));}
 get bytes(){return new TextEncoder().encode(this.reason.trim()).length;}
 get validReason(){return [...this.reason.trim()].length>=10 && this.bytes<=500;}
 get valid(){return this.auth.role()==='owner'&&this.verified&&uuid.test(this.id.trim())&&this.validPhone&&this.validReason;}
 approve(){
   if(!this.valid)return;
   const body={visitor_id:this.id.trim(),phone:phoneNumber(this.phone),reason:this.reason.trim()};
   return this.run(async()=>{
     await this.api.send('visitor-recovery',body);
     this.id=this.phone=this.reason='';this.verified=false;
     this.note.set('Смена номера одобрена. Посетитель может завершить её в разделе «Нет доступа к номеру».');
   });
 }
}
