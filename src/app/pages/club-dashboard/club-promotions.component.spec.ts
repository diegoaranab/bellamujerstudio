import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { AdminClubApiClient, AdminClubApiError } from '../../core/services/admin-club-api.client';
import { CLUB_PROMOTION_ADMIN_CAPABILITIES } from './club-promotion-admin.config';
import { ClubPromotionsComponent } from './club-promotions.component';
import { changedPromotionFields, createPromotionForm, editorValues, formatPromotionSchedule, rebasePromotionDraft } from './club-promotion-editor';
import { AuthService } from '../../core/auth/auth.service';
import { ClubPromotionMutations } from './club-promotion-mutations.service';

const promotion = { promotionId: 'private-id', title: 'Título '.repeat(20), description: 'Descripción '.repeat(40), status: 'active' as const, startsAtISO: '2026-11-21T19:05:00.000Z', endsAtISO: '2026-11-30T18:00:00.000Z', createdAtISO: '2026-01-01T00:00:00.000Z', updatedAtISO: '2026-01-02T00:00:00.000Z' };

describe('ClubPromotionsComponent', () => {
  const api = { isConfigured: true, listPromotions: vi.fn(), createPromotion: vi.fn(), updatePromotion: vi.fn(), deletePromotion: vi.fn() };
  function setup(enabled = false) {
    TestBed.configureTestingModule({ imports: [ClubPromotionsComponent], providers: [{ provide: AdminClubApiClient, useValue: api }, { provide: CLUB_PROMOTION_ADMIN_CAPABILITIES, useValue: { mutationsEnabled: enabled } }] });
    const fixture = TestBed.createComponent(ClubPromotionsComponent);
    fixture.detectChanges();
    return fixture;
  }
  beforeEach(() => { api.isConfigured = true; vi.clearAllMocks(); });
  it('loads once, preserves server order and displays only useful fields', () => {
    api.listPromotions.mockReturnValue(of({ items: [promotion, { ...promotion, promotionId: 'other-id', title: 'Segunda', status: 'inactive' }] }));
    const fixture = setup(); const text = fixture.nativeElement.textContent as string;
    expect(api.listPromotions).toHaveBeenCalledTimes(1);
    expect(text.indexOf(promotion.title)).toBeLessThan(text.indexOf('Segunda'));
    expect(text).toContain(promotion.description); expect(text).toContain('Activa'); expect(text).toContain('Inactiva');
    expect(text).toContain(formatPromotionSchedule(promotion.startsAtISO)); expect(text).toContain(formatPromotionSchedule(promotion.endsAtISO));
    expect(text).not.toContain(promotion.promotionId); expect(text).not.toContain(promotion.createdAtISO); expect(text).not.toContain(promotion.updatedAtISO);
    expect(fixture.nativeElement.querySelectorAll('button').length).toBe(0);
    expect(api.createPromotion).not.toHaveBeenCalled(); expect(api.updatePromotion).not.toHaveBeenCalled(); expect(api.deletePromotion).not.toHaveBeenCalled();
  });
  it('uses an explicit Mexico City timezone', () => {
    expect(formatPromotionSchedule(promotion.startsAtISO)).toBe(new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Mexico_City', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(promotion.startsAtISO)));
    expect(formatPromotionSchedule(promotion.startsAtISO)).toContain('13:05');
  });
  it('does not call the API if unconfigured', () => { api.isConfigured = false; setup(); expect(api.listPromotions).not.toHaveBeenCalled(); });
  it('shows loading then empty', () => {
    const response = new Subject<{ items: never[] }>(); api.listPromotions.mockReturnValue(response);
    const fixture = setup(); expect(fixture.nativeElement.textContent).toContain('Cargando promociones');
    response.next({ items: [] }); fixture.detectChanges(); expect(fixture.nativeElement.textContent).toContain('Aún no hay promociones');
  });
  it('shows safe errors and retries', () => {
    api.listPromotions.mockReturnValueOnce(throwError(() => new AdminClubApiError('server', 'Error seguro'))).mockReturnValueOnce(of({ items: [promotion] }));
    const fixture = setup(); expect(fixture.nativeElement.textContent).toContain('Error seguro');
    fixture.nativeElement.querySelector('button').click(); fixture.detectChanges();
    expect(api.listPromotions).toHaveBeenCalledTimes(2); expect(fixture.nativeElement.textContent).toContain(promotion.title);
  });
});


const draft = {
  title: 'Título', description: 'Descripción', status: 'active' as const,
  startsAtLocal: '2026-12-01T10:00', endsAtLocal: '2026-12-02T10:00',
};

describe('promotion authoring and reconciliation', () => {
  it('requires explicit status and valid calendar dates, precision, content and interval', () => {
    const form = createPromotionForm();
    expect(form.value.status).toBe('');
    expect(form.invalid).toBe(true);
    form.setValue(draft);
    expect(form.valid).toBe(true);
    for (const [field, values] of Object.entries({
      title: ['', ' x', 'x'.repeat(101), 'x\nx'],
      description: ['', 'x ', 'x'.repeat(501), 'x\tx'], status: ['', 'paused'],
      startsAtLocal: ['', '2026-02-29T10:00', '2026-12-01T24:00', '2026-12-01T10:00:00', '2026-12-01T10:00Z'],
      endsAtLocal: ['', '2026-12-01T10:00', '2026-11-30T10:00'],
    })) {
      for (const value of values) {
        form.setValue(draft);
        form.get(field)!.setValue(value);
        expect(form.invalid, `${field}: ${value}`).toBe(true);
      }
    }
    form.setValue({ ...draft, title: '🌸'.repeat(100), description: 'Una línea\nOtra línea' });
    expect(form.valid).toBe(true);
  });

  it('resolves Mexico City midnight and historic DST using the IANA zone', () => {
    expect(editorValues({
      ...promotion, startsAtISO: '2026-12-01T06:00:00.000Z', endsAtISO: '2021-07-09T05:05:00.000Z',
    })).toMatchObject({ startsAtLocal: '2026-12-01T00:00', endsAtLocal: '2021-07-09T00:05' });
  });

  it('keeps server precision on unrelated edits and pairs schedule endpoints on a change', () => {
    const original = { ...promotion, startsAtISO: '2026-11-21T19:05:59.123Z' };
    const values = editorValues(original);
    const token = { expectedUpdatedAtISO: original.updatedAtISO };
    expect(changedPromotionFields(original, values)).toEqual(token);
    expect(changedPromotionFields(original, { ...values, title: 'Nuevo' })).toEqual({ ...token, title: 'Nuevo' });
    expect(changedPromotionFields(original, { ...values, endsAtLocal: '2026-11-30T19:00' })).toEqual({
      ...token, startsAtLocal: '2026-11-21T13:05', endsAtLocal: '2026-11-30T19:00',
    });
  });

  it('allows content edits with an unchanged canonical interval shorter than a minute', () => {
    const baseline = { ...promotion, description: 'Descripción histórica', endsAtISO: '2026-11-21T19:05:30.000Z' };
    const original = editorValues(baseline);
    const form = createPromotionForm((start, end) => start === original.startsAtLocal && end === original.endsAtLocal);
    form.setValue({ ...original, title: 'Otro título' });
    expect(form.valid).toBe(true);
    expect(changedPromotionFields(baseline, form.getRawValue() as typeof draft)).toEqual({
      expectedUpdatedAtISO: baseline.updatedAtISO, title: 'Otro título',
    });
    form.controls.startsAtLocal.setValue('2026-11-21T13:06');
    expect(form.hasError('interval')).toBe(true);
  });

  it('rebases only fields edited by the administrator, including independent schedule endpoints', () => {
    const current = { ...promotion, title: 'Título del servidor', endsAtISO: '2026-12-01T17:30:00.000Z' };
    const mine = { ...editorValues(promotion), description: 'Descripción local', startsAtLocal: '2026-11-21T14:00' };
    expect(rebasePromotionDraft(promotion, current, mine)).toMatchObject({
      title: current.title, description: mine.description, startsAtLocal: mine.startsAtLocal, endsAtLocal: '2026-12-01T11:30',
    });
  });
});

describe('promotion mutation lifecycle', () => {
  const fence = 'bella-mujer.promotion-write-fence.v1';
  const createPromotion = vi.fn();
  const updatePromotion = vi.fn();
  const deletePromotion = vi.fn();
  const getPromotion = vi.fn();
  const listPromotions = vi.fn();
  const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
  let session: ReturnType<typeof signal<object | null>>;
  let service: ClubPromotionMutations;
  let configured: boolean;
  let request: Subject<{ promotion: typeof promotion; replayed: boolean }>;

  function setup(enabled = true) {
    TestBed.configureTestingModule({ providers: [
      { provide: AdminClubApiClient, useValue: { isConfigured: configured, createPromotion, updatePromotion, deletePromotion, getPromotion, listPromotions } },
      { provide: CLUB_PROMOTION_ADMIN_CAPABILITIES, useValue: { mutationsEnabled: enabled } },
      { provide: AuthService, useValue: { adminSession: session } },
    ] });
    return TestBed.inject(ClubPromotionMutations);
  }

  const settle = async () => {
    await Promise.resolve();
    await Promise.resolve();
    TestBed.tick();
  };

  beforeEach(() => {
    localStorage.removeItem(fence);
    vi.resetAllMocks();
    configured = true;
    session = signal({});
    request = new Subject();
    createPromotion.mockReturnValue(request);
    listPromotions.mockReturnValue(of({ items: [] }));
    Object.defineProperty(navigator, 'locks', {
      configurable: true, value: { request: async (_name: string, callback: () => boolean) => callback() },
    });
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    localStorage.removeItem(fence);
    if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
    else Reflect.deleteProperty(navigator, 'locks');
  });

  it.each(['capability', 'API configuration'])('blocks every mutation without %s', async option => {
    configured = option !== 'API configuration';
    service = setup(option !== 'capability');
    service.create(draft);
    service.update(promotion, { expectedUpdatedAtISO: promotion.updatedAtISO, title: 'Changed' });
    service.delete(promotion);
    await settle();
    expect(createPromotion).not.toHaveBeenCalled();
    expect(updatePromotion).not.toHaveBeenCalled();
    expect(deletePromotion).not.toHaveBeenCalled();
    expect(localStorage.getItem(fence)).toBeNull();
  });

  it('retains an exact frozen attempt through lost responses and definitive retry errors', async () => {
    service = setup();
    service.create(draft);
    service.create(draft);
    service.delete(promotion);
    await settle();
    const originalCall = createPromotion.mock.calls[0];
    expect(createPromotion).toHaveBeenCalledTimes(1);
    expect(Object.isFrozen(originalCall[0])).toBe(true);
    expect(localStorage.getItem(fence)).toMatch(/^[a-f0-9-]{36}$/);
    expect(localStorage.getItem(fence)).not.toEqual(originalCall[1]);
    expect(deletePromotion).not.toHaveBeenCalled();
    request.error(new AdminClubApiError('server', 'Servidor'));
    createPromotion.mockReturnValueOnce(throwError(() => new AdminClubApiError('authentication', 'Sesión')))
      .mockReturnValueOnce(of({ promotion, replayed: true }));
    service.retryCreate();
    expect(service.state()?.phase).toBe('retry-create');
    service.retryCreate();
    expect(createPromotion.mock.calls).toEqual([originalCall, originalCall, originalCall]);
    expect(createPromotion.mock.calls[2][0]).toBe(originalCall[0]);
    expect(service.outcome()?.kind).toBe('success');
    expect(localStorage.getItem(fence)).toBeNull();
  });

  it.each(['logout', 'expiration', 'identity change'])('isolates an abandoned attempt after %s', async (change) => {
    service = setup();
    service.create(draft);
    await settle();
    if (change !== 'identity change') {
      session.set(null);
      expect(service.state()).toBeNull();
      TestBed.tick();
    }
    session.set({});
    TestBed.tick();
    expect(service.state()).toBeNull();
    expect(service.blocked()).toBe(true);
    service.retryCreate();
    service.create(draft);
    request.next({ promotion, replayed: false });
    expect(createPromotion).toHaveBeenCalledTimes(1);
    expect(service.outcome()).toBeNull();
    expect(localStorage.getItem(fence)).not.toBeNull();
  });

  it('fails closed when the browser cannot serialize claims', async () => {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
    service = setup();
    service.create(draft);
    await settle();
    expect(service.blocked()).toBe(true);
    expect(createPromotion).not.toHaveBeenCalled();
    expect(localStorage.getItem(fence)).toBeNull();
  });

  it('holds ambiguous writes when the detail read still has the original revision', async () => {
    service = setup();
    updatePromotion.mockReturnValueOnce(throwError(() => new AdminClubApiError('network', 'Red')))
      .mockReturnValueOnce(of({ promotion: { ...promotion, title: 'Editado' } }));
    getPromotion.mockReturnValue(of({ promotion }));
    const patch = { expectedUpdatedAtISO: promotion.updatedAtISO, title: 'Editado' };
    service.update(promotion, patch);
    await settle();
    service.checkCurrent();
    service.acceptCurrent();
    expect(service.state()?.phase).toBe('reconcile');
    expect(updatePromotion).toHaveBeenCalledTimes(1);
    service.retryConditional(promotion);
    expect(updatePromotion).toHaveBeenCalledTimes(2);
    expect(updatePromotion.mock.calls[1]).toEqual(updatePromotion.mock.calls[0]);
    expect(service.outcome()?.kind).toBe('success');
  });

  it.each(['update', 'delete'] as const)('preserves uncertainty and the fence across repeated %s retry conflicts', async kind => {
    service = setup();
    const write = kind === 'update' ? updatePromotion : deletePromotion;
    const patch = { expectedUpdatedAtISO: promotion.updatedAtISO, title: 'Editado' };
    write.mockReturnValueOnce(throwError(() => new AdminClubApiError('network', 'Red')))
      .mockReturnValue(throwError(() => new AdminClubApiError('conflict', 'Conflicto', 'PROMOTION_CONFLICT')));
    getPromotion.mockReturnValue(of({ promotion }));
    if (kind === 'update') service.update(promotion, patch);
    else service.delete(promotion);
    await settle();
    const marker = localStorage.getItem(fence);
    expect(marker).not.toBeNull();
    for (let i = 0; i < 2; i++) {
      service.checkCurrent();
      service.retryConditional(promotion);
      expect(service.state()).toMatchObject({ phase: 'reconcile', reason: 'uncertain' });
      service.checkCurrent();
      service.acceptCurrent();
      expect(service.state()).toMatchObject({ phase: 'reconcile', reason: 'uncertain', current: promotion });
      expect(localStorage.getItem(fence)).toBe(marker);
      service.create(draft);
      service.update(promotion, patch);
      service.delete(promotion);
      expect(write).toHaveBeenCalledTimes(i + 2);
      expect(createPromotion).not.toHaveBeenCalled();
      expect(kind === 'update' ? deletePromotion : updatePromotion).not.toHaveBeenCalled();
    }
    expect(write.mock.calls[1]).toEqual(write.mock.calls[0]);
    expect(write.mock.calls[2]).toEqual(write.mock.calls[0]);
    const current = kind === 'update' ? { ...promotion, updatedAtISO: '2026-01-03T00:00:00.000Z' } : null;
    getPromotion.mockReturnValue(current ? of({ promotion: current }) :
      throwError(() => new AdminClubApiError('not-found', 'Ausente', 'PROMOTION_NOT_FOUND')));
    service.checkCurrent();
    expect(service.state()).toMatchObject({ phase: 'reconcile', reason: 'uncertain', current });
    service.acceptCurrent();
    expect(service.state()).toBeNull();
    expect(localStorage.getItem(fence)).toBeNull();
  });

  it('retains uncertain recovery after a failed read and a nonconclusive retry rejection', async () => {
    service = setup();
    updatePromotion.mockReturnValueOnce(throwError(() => new AdminClubApiError('network', 'Red')))
      .mockReturnValueOnce(throwError(() => new AdminClubApiError('authentication', 'Sesión')));
    getPromotion.mockReturnValueOnce(throwError(() => new AdminClubApiError('server', 'Servidor')))
      .mockReturnValue(of({ promotion }));
    service.update(promotion, { expectedUpdatedAtISO: promotion.updatedAtISO, title: 'Editado' });
    await settle();
    const marker = localStorage.getItem(fence);
    service.checkCurrent();
    service.acceptCurrent();
    expect(service.state()).toMatchObject({ phase: 'reconcile', reason: 'uncertain', current: undefined });
    service.checkCurrent();
    service.retryConditional(promotion);
    expect(service.state()).toMatchObject({ phase: 'reconcile', reason: 'uncertain' });
    expect(localStorage.getItem(fence)).toBe(marker);
  });

  it('retains ordinary initial conflict recovery', async () => {
    service = setup();
    deletePromotion.mockReturnValue(throwError(() => new AdminClubApiError('conflict', 'Conflicto', 'PROMOTION_CONFLICT')));
    getPromotion.mockReturnValue(of({ promotion }));
    service.delete(promotion);
    await settle();
    expect(service.state()).toMatchObject({ phase: 'reconcile', reason: 'conflict' });
    service.checkCurrent();
    service.acceptCurrent();
    expect(service.state()).toBeNull();
    expect(localStorage.getItem(fence)).toBeNull();
  });
});
