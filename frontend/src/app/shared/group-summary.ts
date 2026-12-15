import { Component, input } from '@angular/core';
import { AdmissionGroup } from '../core/api/extended';
import { groupText } from '../core/family';

@Component({
  selector: 'app-group-summary',
  template: ` @for (g of groups(); track g.guardian_seat) {
    <p class="note">Взрослый №{{ g.guardian_seat }} · {{ groupText(g, labels() ?? []) }}</p>
  }`,
})
export class GroupSummary {
  groups = input<AdmissionGroup[]>();
  labels = input<string[]>();
  groupText = groupText;
}
