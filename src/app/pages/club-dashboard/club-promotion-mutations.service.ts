import { DOCUMENT } from '@angular/common';
import { computed, DestroyRef, effect, inject, Injectable, signal } from '@angular/core';
import { Observable, Subscription, timeout } from 'rxjs';
import { AuthService } from '../../core/auth/auth.service';
import {
  AdminClubApiClient,
  AdminClubApiError,
  AdminClubPromotion,
  AdminClubPromotionCreateRequest,
  AdminClubPromotionUpdateRequest,
} from '../../core/services/admin-club-api.client';
import { CLUB_PROMOTION_ADMIN_CAPABILITIES } from './club-promotion-admin.config';

type Create = {
  kind: 'create';
  request: Readonly<AdminClubPromotionCreateRequest>;
  key: string;
};
type Update = {
  kind: 'update';
  baseline: AdminClubPromotion;
  request: Readonly<AdminClubPromotionUpdateRequest>;
};
type Delete = { kind: 'delete'; baseline: AdminClubPromotion };
export type PromotionTargetMutation = Update | Delete;
type Operation = Create | PromotionTargetMutation;
type Attempt = { readonly operation: Operation; readonly session: object; readonly fence: string };
type State =
  | { phase: 'sending'; operation: Operation }
  | { phase: 'retry-create'; operation: Create; message: string }
  | {
      phase: 'reconcile';
      operation: PromotionTargetMutation;
      reason: 'conflict' | 'uncertain';
      current?: AdminClubPromotion | null;
      checking: boolean;
      message: string;
    };
type Outcome = {
  kind: 'success' | 'missing' | 'error';
  action: Operation['kind'];
  message: string;
  promotion?: AdminClubPromotion;
};

// Shared across tabs on this origin. The only durable value is a random marker, with no
// administrator identity, credentials, promotion data, or idempotency key.
const FENCE = 'bella-mujer.promotion-write-fence.v1';
const REQUEST_DEADLINE_MS = 20_000;
const UNKNOWN_FENCE = 'unknown';

@Injectable({ providedIn: 'root' })
export class ClubPromotionMutations {
  private readonly api = inject(AdminClubApiClient);
  private readonly auth = inject(AuthService);
  private readonly capabilities = inject(CLUB_PROMOTION_ADMIN_CAPABILITIES);
  private readonly window = inject(DOCUMENT).defaultView;
  private readonly destroyRef = inject(DestroyRef);
  private readonly stateValue = signal<State | null>(null);
  private readonly outcomeValue = signal<{ session: object; result: Outcome } | null>(null);
  private readonly owner = signal<Attempt | null>(null);
  private readonly fence = signal<string | null>(null);
  private request?: Subscription;

  readonly session = this.auth.adminSession;
  readonly state = computed(() => this.ownedAttempt() ? this.stateValue() : null);
  readonly outcome = computed(() => {
    const outcome = this.outcomeValue();
    return outcome?.session === this.session() ? outcome?.result ?? null : null;
  });
  readonly blocked = computed(() => {
    const fence = this.fence();
    return fence !== null && fence !== this.ownedAttempt()?.fence;
  });

  constructor() {
    if (!this.capabilities.mutationsEnabled || !this.api.isConfigured) return;
    this.readFence();
    const syncFence = (event: StorageEvent) => {
      if (event.key === FENCE || event.key === null) this.readFence();
    };
    this.window?.addEventListener('storage', syncFence);
    this.destroyRef.onDestroy(() => {
      this.window?.removeEventListener('storage', syncFence);
      this.request?.unsubscribe();
    });
    effect(() => {
      const session = this.session();
      const attempt = this.owner();
      if (attempt && attempt.session !== session) {
        this.request?.unsubscribe();
        this.owner.set(null);
        this.stateValue.set(null);
      }
      const outcome = this.outcomeValue();
      if (outcome && outcome.session !== session) this.outcomeValue.set(null);
    });
  }

  create(request: AdminClubPromotionCreateRequest): void {
    if (!this.canStart()) return;
    try {
      this.start({ kind: 'create', request: Object.freeze({ ...request }), key: this.newUuid() });
    } catch {
      this.reportUnavailableStorage();
    }
  }

  update(baseline: AdminClubPromotion, request: AdminClubPromotionUpdateRequest): void {
    this.start({ kind: 'update', baseline, request: Object.freeze({ ...request }) });
  }

  delete(baseline: AdminClubPromotion): void {
    this.start({ kind: 'delete', baseline });
  }

  retryCreate(): void {
    const attempt = this.ownedAttempt();
    const state = this.state();
    if (attempt && state?.phase === 'retry-create' && this.ownsFence(attempt)) {
      this.send(attempt, true);
    }
  }

  checkCurrent(): void {
    const attempt = this.ownedAttempt();
    const state = this.state();
    if (!attempt || state?.phase !== 'reconcile' || state.checking) return;
    this.stateValue.set({ ...state, checking: true, current: undefined, message: '' });
    this.request = this.api.getPromotion(state.operation.baseline.promotionId, attempt.session)
      .pipe(timeout(REQUEST_DEADLINE_MS))
      .subscribe({
        next: ({ promotion }) => {
          if (this.isCurrent(attempt)) {
            this.stateValue.set({ ...state, checking: false, current: promotion, message: '' });
          }
        },
        error: (error: unknown) => {
          if (!this.isCurrent(attempt)) return;
          if (this.isMissing(error)) {
            this.stateValue.set({ ...state, checking: false, current: null, message: '' });
            return;
          }
          this.stateValue.set({
            ...state, checking: false, current: undefined,
            message: this.safeMessage(error, 'No fue posible comprobar el estado de la promoción.'),
          });
        },
      });
  }

  acceptCurrent(): void {
    const attempt = this.ownedAttempt();
    const state = this.state();
    if (!attempt || state?.phase !== 'reconcile' || state.checking || state.current === undefined) return;
    // An unchanged version may still be the target of a late conditional write. Keep
    // ownership until the next deliberate action finishes or an operator reconciles it.
    if (state.reason === 'uncertain' && state.current?.updatedAtISO === state.operation.baseline.updatedAtISO) {
      return;
    }
    this.release(attempt);
    this.owner.set(null);
    this.stateValue.set(null);
  }

  retryConditional(baseline: AdminClubPromotion): void {
    const attempt = this.ownedAttempt();
    const state = this.state();
    if (!attempt || state?.phase !== 'reconcile' || state.checking ||
        state.reason !== 'uncertain' || state.current !== baseline ||
        baseline.updatedAtISO !== state.operation.baseline.updatedAtISO || !this.ownsFence(attempt)) return;
    const retry = { ...attempt, operation: { ...state.operation, baseline } };
    this.owner.set(retry);
    this.send(retry, true);
  }

  clearOutcome(): void {
    this.outcomeValue.set(null);
  }

  private ownedAttempt(): Attempt | null {
    const attempt = this.owner();
    return attempt?.session === this.session() ? attempt : null;
  }

  private isCurrent(attempt: Attempt): boolean {
    return this.ownedAttempt() === attempt;
  }

  private canStart(): boolean {
    return this.api.isConfigured && this.capabilities.mutationsEnabled &&
      !!this.session() && !this.owner() && !this.blocked();
  }

  private start(operation: Operation): void {
    const session = this.session();
    if (!session || !this.canStart()) return;
    let marker: string;
    try {
      marker = this.newUuid();
    } catch {
      this.reportUnavailableStorage();
      return;
    }
    const attempt: Attempt = { operation, session, fence: marker };
    this.clearOutcome();
    this.owner.set(attempt);
    this.stateValue.set({ phase: 'sending', operation });
    void this.claim(attempt);
  }

  private async claim(attempt: Attempt): Promise<void> {
    try {
      const locks = this.window?.navigator.locks;
      if (!locks) throw new Error();
      const acquired = await locks.request(FENCE, () => {
        if (!this.isCurrent(attempt) || this.readFence() !== null) return false;
        this.window!.localStorage.setItem(FENCE, attempt.fence);
        return this.readFence() === attempt.fence;
      });
      if (!this.isCurrent(attempt)) return;
      if (acquired) {
        this.send(attempt);
      } else {
        this.finish(attempt, 'error', 'Hay una solicitud pendiente de verificar en este navegador.');
      }
    } catch {
      if (this.isCurrent(attempt)) {
        this.finish(attempt, 'error', 'El navegador no permite proteger la solicitud. No se envió ningún cambio.');
        this.reportUnavailableStorage();
      }
    }
  }

  private send(attempt: Attempt, afterUncertain = false): void {
    const { operation, session } = attempt;
    this.stateValue.set({ phase: 'sending', operation });
    let response: Observable<{ promotion?: AdminClubPromotion } | { deleted: true }>;
    switch (operation.kind) {
      case 'create':
        response = this.api.createPromotion(operation.request, operation.key, session);
        break;
      case 'update':
        response = this.api.updatePromotion(operation.baseline.promotionId, operation.request, session);
        break;
      case 'delete':
        response = this.api.deletePromotion(operation.baseline.promotionId, {
          expectedUpdatedAtISO: operation.baseline.updatedAtISO,
        }, session);
        break;
    }
    this.request = response.pipe(timeout(REQUEST_DEADLINE_MS)).subscribe({
      next: (result) => {
        if (!this.isCurrent(attempt)) return;
        const message = { create: 'Promoción creada.', update: 'Cambios guardados.', delete: 'Promoción eliminada.' };
        this.finish(attempt, 'success', message[operation.kind], 'promotion' in result ? result.promotion : undefined);
      },
      error: (error: unknown) => {
        if (this.isCurrent(attempt)) this.handleFailure(attempt, error, afterUncertain);
      },
    });
  }

  private handleFailure(attempt: Attempt, error: unknown, afterUncertain: boolean): void {
    const { operation } = attempt;
    const ambiguous = !(error instanceof AdminClubApiError) || error.kind === 'network' || error.kind === 'server';
    if (operation.kind === 'create') {
      if (afterUncertain || ambiguous || error.code === 'IDEMPOTENCY_CONFLICT') {
        this.stateValue.set({
          phase: 'retry-create', operation,
          message: error instanceof AdminClubApiError && error.code === 'IDEMPOTENCY_CONFLICT'
            ? 'Pide al equipo del Club que verifique esta solicitud antes de volver a crear la promoción.'
            : !ambiguous && error.kind === 'authentication' ? error.message : '',
        });
      } else {
        this.finish(attempt, 'error', error.message);
      }
      return;
    }

    if (this.isMissing(error)) {
      this.finish(attempt, 'missing', 'La promoción ya no existe. Se actualizará el catálogo.');
    } else if (!afterUncertain && error instanceof AdminClubApiError && error.code === 'PROMOTION_CONFLICT') {
      this.stateValue.set({ phase: 'reconcile', operation, reason: 'conflict', checking: false, message: '' });
    } else if (afterUncertain || ambiguous) {
      this.stateValue.set({
        phase: 'reconcile', operation, reason: 'uncertain', checking: false,
        message: ambiguous ? '' : this.safeMessage(error, ''),
      });
    } else {
      this.finish(attempt, 'error', this.safeMessage(error, 'No fue posible completar la solicitud.'));
    }
  }

  private finish(attempt: Attempt, kind: Outcome['kind'], message: string, promotion?: AdminClubPromotion): void {
    this.release(attempt);
    this.owner.set(null);
    this.stateValue.set(null);
    this.outcomeValue.set({ session: attempt.session, result: { kind, action: attempt.operation.kind, message, promotion } });
  }

  private ownsFence(attempt: Attempt): boolean {
    return this.readFence() === attempt.fence;
  }

  private release(attempt: Attempt): void {
    try {
      if (this.ownsFence(attempt)) this.window!.localStorage.removeItem(FENCE);
    } catch {
      this.reportUnavailableStorage();
      return;
    }
    this.readFence();
  }

  private readFence(): string | null {
    try {
      const marker = this.window?.localStorage.getItem(FENCE) ?? null;
      this.fence.set(marker);
      return marker;
    } catch {
      this.reportUnavailableStorage();
      return UNKNOWN_FENCE;
    }
  }

  private reportUnavailableStorage(): void {
    this.fence.set(UNKNOWN_FENCE);
  }

  private newUuid(): string {
    return this.window!.crypto.randomUUID();
  }

  private isMissing(error: unknown): boolean {
    return error instanceof AdminClubApiError && error.code === 'PROMOTION_NOT_FOUND';
  }

  private safeMessage(error: unknown, fallback: string): string {
    return error instanceof AdminClubApiError ? error.message : fallback;
  }
}
