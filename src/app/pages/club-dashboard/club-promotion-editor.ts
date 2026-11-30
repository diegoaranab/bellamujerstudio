import { FormControl, FormGroup, ValidatorFn, Validators } from '@angular/forms';
import {
  AdminClubPromotion,
  AdminClubPromotionCreateRequest,
  AdminClubPromotionUpdateRequest,
} from '../../core/services/admin-club-api.client';

const studioZone = 'America/Mexico_City';
const displaySchedule = new Intl.DateTimeFormat('es-MX', {
  timeZone: studioZone, day: 'numeric', month: 'short', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const editorSchedule = new Intl.DateTimeFormat('en-CA', {
  timeZone: studioZone, calendar: 'gregory', numberingSystem: 'latn', era: 'short',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  hourCycle: 'h23',
});

export function formatPromotionSchedule(utcISO: string): string {
  return displaySchedule.format(new Date(utcISO));
}

export function promotionLocalMinute(utcISO: string): string {
  const parts = Object.fromEntries(
    editorSchedule.formatToParts(new Date(utcISO)).map(({ type, value }) => [type, value]),
  );
  const year = parts['era'] === 'BC' ? 1 - Number(parts['year']) : Number(parts['year']);
  return `${String(year).padStart(4, '0')}-${parts['month']}-${parts['day']}T${parts['hour']}:${parts['minute']}`;
}

export function editorValues(promotion: AdminClubPromotion): AdminClubPromotionCreateRequest {
  return {
    title: promotion.title, description: promotion.description, status: promotion.status,
    startsAtLocal: promotionLocalMinute(promotion.startsAtISO),
    endsAtLocal: promotionLocalMinute(promotion.endsAtISO),
  };
}

export function changedPromotionFields(
  baseline: AdminClubPromotion,
  values: AdminClubPromotionCreateRequest,
): AdminClubPromotionUpdateRequest {
  const original = editorValues(baseline);
  const request: AdminClubPromotionUpdateRequest = { expectedUpdatedAtISO: baseline.updatedAtISO };
  if (values.title !== original.title) request.title = values.title;
  if (values.description !== original.description) request.description = values.description;
  if (values.status !== original.status) request.status = values.status;
  if (values.startsAtLocal !== original.startsAtLocal || values.endsAtLocal !== original.endsAtLocal) {
    request.startsAtLocal = values.startsAtLocal;
    request.endsAtLocal = values.endsAtLocal;
  }
  return request;
}

export function rebasePromotionDraft(
  original: AdminClubPromotion, current: AdminClubPromotion, draft: AdminClubPromotionCreateRequest,
): AdminClubPromotionCreateRequest {
  const before = editorValues(original);
  const latest = editorValues(current);
  return {
    title: draft.title === before.title ? latest.title : draft.title,
    description: draft.description === before.description ? latest.description : draft.description,
    status: draft.status === before.status ? latest.status : draft.status,
    startsAtLocal: draft.startsAtLocal === before.startsAtLocal ? latest.startsAtLocal : draft.startsAtLocal,
    endsAtLocal: draft.endsAtLocal === before.endsAtLocal ? latest.endsAtLocal : draft.endsAtLocal,
  };
}

function textValidator(max: number, description = false): ValidatorFn {
  return ({ value }) => {
    const controls = description ? /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/ : /[\u0000-\u001f\u007f-\u009f]/;
    return value && value.trim() === value && Array.from(value).length <= max && !controls.test(value)
      ? null : { invalidText: true };
  };
}

const localMinute: ValidatorFn = ({ value }) => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) {
    return { invalidMinute: true };
  }
  // UTC is used only to reject calendar overflow. Studio timezone conversion is server-side.
  const candidate = `${value}:00.000Z`;
  const date = new Date(candidate);
  return Number.isFinite(date.getTime()) && date.toISOString() === candidate ? null : { invalidMinute: true };
};

export function createPromotionForm(unchangedSchedule?: (start: string, end: string) => boolean) {
  const form = new FormGroup({
    title: new FormControl('', { nonNullable: true, validators: [textValidator(100)] }),
    description: new FormControl('', { nonNullable: true, validators: [textValidator(500, true)] }),
    status: new FormControl('', { nonNullable: true, validators: [Validators.pattern(/^(active|inactive)$/), Validators.required] }),
    startsAtLocal: new FormControl('', { nonNullable: true, validators: [localMinute] }),
    endsAtLocal: new FormControl('', { nonNullable: true, validators: [localMinute] }),
  });
  form.addValidators(() => {
    const { startsAtLocal: start, endsAtLocal: end } = form.controls;
    if (!start.valid || !end.valid || unchangedSchedule?.(start.value, end.value)) return null;
    return start.value >= end.value ? { interval: true } : null;
  });
  return form;
}
