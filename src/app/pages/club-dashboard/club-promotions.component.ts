import { DOCUMENT } from '@angular/common';
import { Component, DestroyRef, ElementRef, effect, inject, signal, ViewChild } from '@angular/core';
import { ReactiveFormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription } from 'rxjs';
import {
  AdminClubApiClient,
  AdminClubApiError,
  AdminClubPromotion,
  AdminClubPromotionCreateRequest,
} from '../../core/services/admin-club-api.client';
import { CLUB_PROMOTION_ADMIN_CAPABILITIES } from './club-promotion-admin.config';
import { ClubPromotionMutations, PromotionTargetMutation } from './club-promotion-mutations.service';
import {
  changedPromotionFields,
  createPromotionForm,
  editorValues,
  formatPromotionSchedule,
  promotionLocalMinute,
  rebasePromotionDraft,
} from './club-promotion-editor';

type Confirmation = {
  operation: PromotionTargetMutation;
  heading: string;
  action: string;
  effects: string[];
  retry: boolean;
};

@Component({
  selector: 'app-club-promotions',
  imports: [ReactiveFormsModule],
  templateUrl: './club-promotions.component.html',
  styleUrl: './club-promotions.component.scss',
})
export class ClubPromotionsComponent {
  private readonly api = inject(AdminClubApiClient);
  private readonly destroyRef = inject(DestroyRef);
  private readonly document = inject(DOCUMENT);
  protected readonly configured = this.api.isConfigured;
  protected readonly mutationsEnabled = inject(CLUB_PROMOTION_ADMIN_CAPABILITIES).mutationsEnabled;
  protected readonly mutations = this.configured && this.mutationsEnabled ? inject(ClubPromotionMutations) : null;

  @ViewChild('pageTitle') private pageTitle?: ElementRef<HTMLElement>;
  @ViewChild('newPromotionButton') private newPromotionButton?: ElementRef<HTMLButtonElement>;
  @ViewChild('titleInput') private titleInput?: ElementRef<HTMLInputElement>;
  @ViewChild('validationSummary') private validationSummary?: ElementRef<HTMLElement>;
  @ViewChild('recoveryHeading') private recoveryHeading?: ElementRef<HTMLElement>;
  @ViewChild('confirmationDialog') private confirmationDialog?: ElementRef<HTMLDialogElement>;

  protected readonly editor = signal<'create' | AdminClubPromotion | null>(null);
  protected readonly confirmation = signal<Confirmation | null>(null);
  protected readonly submitted = signal(false);
  protected readonly feedback = signal('');
  protected readonly form = createPromotionForm((start, end) => {
    const baseline = this.editor();
    return !!baseline && baseline !== 'create' &&
      start === promotionLocalMinute(baseline.startsAtISO) && end === promotionLocalMinute(baseline.endsAtISO);
  });
  protected readonly state = signal<'loading' | 'ready' | 'empty' | 'error'>('loading');
  protected readonly items = signal<AdminClubPromotion[]>([]);
  protected readonly errorMessage = signal('');
  protected readonly formatSchedule = formatPromotionSchedule;
  private catalogRequest?: Subscription;
  private editorTrigger?: HTMLElement;
  private dialogTrigger?: HTMLElement;

  constructor() {
    if (this.configured && !this.mutations?.outcome()) this.load();
    if (!this.mutations) return;

    const mutations = this.mutations;
    let previousSession = mutations.session();
    let previousRecoveryPhase = '';
    let previousCurrent: AdminClubPromotion | null | undefined;
    let previousOutcome = mutations.outcome();

    this.restoreEditor();
    if (previousOutcome) this.load();
    effect(() => {
      const session = mutations.session();
      const operation = mutations.state();
      const outcome = mutations.outcome();
      if (session !== previousSession) {
        previousSession = session;
        this.closeConfirmation();
        this.resetEditor();
        this.feedback.set('');
        this.load();
      }

      const phase = operation?.phase ?? '';
      const current = operation?.phase === 'reconcile' ? operation.current : undefined;
      if ((phase && phase !== previousRecoveryPhase) || (current !== undefined && current !== previousCurrent)) {
        this.focusLater(() => this.recoveryHeading?.nativeElement);
      }
      if (current === null && previousCurrent !== null) this.load();
      previousRecoveryPhase = phase;
      previousCurrent = current;

      if (outcome && outcome !== previousOutcome) {
        if (outcome.kind !== 'error') {
          this.resetEditor();
          this.load();
          this.focusLater(() => this.pageTitle?.nativeElement);
        } else if (outcome.action === 'delete') {
          this.focusLater(() => this.dialogTrigger);
        }
      }
      previousOutcome = outcome;
    });
  }

  protected load(): void {
    if (!this.configured) return;
    this.catalogRequest?.unsubscribe();
    this.state.set('loading');
    this.items.set([]);
    const session = this.mutations?.session();
    this.catalogRequest = this.api.listPromotions().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: ({ items }) => {
        if (session !== this.mutations?.session()) return;
        this.items.set(items);
        this.state.set(items.length ? 'ready' : 'empty');
      },
      error: (error: unknown) => {
        if (session !== this.mutations?.session()) return;
        const message = this.mutations?.outcome()?.kind === 'success' && !(error instanceof AdminClubApiError && error.kind === 'authentication')
          ? 'No pudimos actualizar el catálogo. Reintenta la consulta.'
          : error instanceof AdminClubApiError ? error.message : 'No fue posible cargar las promociones. Intenta de nuevo.';
        this.errorMessage.set(message);
        this.state.set('error');
      },
    });
  }

  protected openEditor(event: Event, promotion?: AdminClubPromotion): void {
    if (!this.canMutate() || this.editor()) return;
    this.editorTrigger = event.currentTarget as HTMLElement;
    this.mutations?.clearOutcome();
    this.feedback.set('');
    this.editor.set(promotion ?? 'create');
    this.form.reset(promotion ? editorValues(promotion) : undefined);
    this.focusLater(() => this.titleInput?.nativeElement);
  }

  protected cancel(): void {
    if (this.mutations?.state()) return;
    const creating = this.editor() === 'create';
    this.resetEditor();
    this.mutations?.clearOutcome();
    this.focusLater(() => creating ? this.newPromotionButton?.nativeElement : this.editorTrigger);
  }

  protected submit(event?: Event): void {
    const editor = this.editor();
    if (!this.canMutate() || !editor || this.confirmation()) return;
    this.feedback.set('');
    if (!this.validateDraft()) return;

    const values = this.draft();
    if (editor === 'create') {
      this.mutations?.create(values);
      return;
    }
    const request = changedPromotionFields(editor, values);
    if (Object.keys(request).length === 1) {
      this.feedback.set('No hay cambios para guardar.');
      return;
    }
    const operation: PromotionTargetMutation = { kind: 'update', baseline: editor, request };
    if (editor.status === 'active' || request.status === 'active') {
      this.askConfirmation(operation, this.eventTrigger(event));
    } else {
      this.mutations?.update(editor, request);
    }
  }

  protected askDelete(promotion: AdminClubPromotion, event: Event): void {
    if (!this.canMutate() || this.editor()) return;
    this.mutations?.clearOutcome();
    this.feedback.set('');
    this.askConfirmation({ kind: 'delete', baseline: promotion }, this.eventTrigger(event));
  }

  protected closeConfirmation(restoreFocus = false): void {
    this.confirmation.set(null);
    this.confirmationDialog?.nativeElement.close();
    if (restoreFocus) this.focusLater(() => this.dialogTrigger);
  }

  protected cancelConfirmation(event: Event): void {
    event.preventDefault();
    this.closeConfirmation(true);
  }

  protected confirm(): void {
    const confirmation = this.confirmation();
    if (!confirmation || this.mutations?.blocked()) return;
    this.closeConfirmation();
    const { operation, retry } = confirmation;
    if (retry) {
      this.mutations?.retryConditional(operation.baseline);
    } else if (operation.kind === 'delete') {
      this.mutations?.delete(operation.baseline);
    } else {
      this.mutations?.update(operation.baseline, operation.request);
    }
  }

  protected reconcile(event: Event): void {
    const state = this.mutations?.state();
    if (!state || state.phase !== 'reconcile' || state.checking || state.current === undefined) return;
    const { current, operation } = state;
    if (current && this.unchangedAfterUncertain(state)) {
      this.askConfirmation({ ...operation, baseline: current }, this.eventTrigger(event), true);
      return;
    }

    this.mutations?.acceptCurrent();
    if (!current) {
      this.resetEditor();
      this.feedback.set('La promoción ya no existe en el catálogo.');
      this.focusLater(() => this.pageTitle?.nativeElement);
    } else if (operation.kind === 'delete') {
      this.load();
      this.askConfirmation({ kind: 'delete', baseline: current }, this.eventTrigger(event));
    } else {
      this.form.reset(rebasePromotionDraft(operation.baseline, current, this.draft()));
      this.editor.set(current);
      this.submitted.set(false);
      this.load();
      this.feedback.set('Se cargó la versión actual. Revisa tus cambios antes de guardar.');
      this.focusLater(() => this.titleInput?.nativeElement);
    }
  }

  protected unchangedAfterUncertain(state: {
    reason: 'conflict' | 'uncertain';
    current?: AdminClubPromotion | null;
    operation: PromotionTargetMutation;
  }): boolean {
    return state.reason === 'uncertain' && state.current?.updatedAtISO === state.operation.baseline.updatedAtISO;
  }

  protected dismissRecovery(): void {
    const state = this.mutations?.state();
    if (!state || state.phase !== 'reconcile' || state.checking || state.current === undefined ||
      this.unchangedAfterUncertain(state)) return;
    this.mutations?.acceptCurrent();
    this.resetEditor();
    this.feedback.set(state.current ? 'Se actualizó el catálogo con la información del servidor.' : 'La promoción ya no existe en el catálogo.');
    this.load();
    this.focusLater(() => this.pageTitle?.nativeElement);
  }

  protected firstInvalidField(): void {
    this.validationSummary?.nativeElement.closest('form')?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }

  private validateDraft(): boolean {
    this.submitted.set(true);
    this.form.markAllAsTouched();
    this.form.updateValueAndValidity();
    if (this.form.valid) return true;
    this.focusLater(() => this.validationSummary?.nativeElement);
    return false;
  }

  private draft(): AdminClubPromotionCreateRequest {
    const values = this.form.getRawValue();
    return { ...values, status: values.status as AdminClubPromotion['status'] };
  }

  private askConfirmation(operation: PromotionTargetMutation, trigger?: HTMLElement, retry = false): void {
    const effects: string[] = [];
    let action: string;
    if (operation.kind === 'delete') {
      action = 'Eliminar promoción';
      effects.push('La eliminación es permanente e irreversible.');
      if (operation.baseline.status === 'active') effects.push('Puede cambiar la promoción que ven las socias.');
    } else {
      const { request } = operation;
      action = request.status === 'active' ? 'Activar promoción' :
        request.status === 'inactive' ? 'Desactivar promoción' : 'Guardar cambios';
      if (request.status === 'active') effects.push('La promoción podrá mostrarse a las socias durante su vigencia.');
      if (request.status === 'inactive') effects.push('La promoción dejará de ser elegible para mostrarse a las socias.');
      if (request.title !== undefined || request.description !== undefined) effects.push('Se actualizará el contenido de la promoción.');
      if (request.startsAtLocal !== undefined) effects.push('Se actualizará el periodo de vigencia.');
      if (operation.baseline.status === 'active') effects.push('Los cambios pueden afectar el contenido o la promoción que ven las socias.');
    }
    this.dialogTrigger = trigger;
    this.confirmation.set({ operation, action, heading: retry ? 'Confirmar otro intento' : action, effects, retry });
    this.confirmationDialog?.nativeElement.showModal();
  }

  private restoreEditor(): void {
    const operation = this.mutations?.state()?.operation;
    if (operation?.kind === 'create') {
      this.editor.set('create');
      this.form.reset(operation.request);
    } else if (operation?.kind === 'update') {
      this.editor.set(operation.baseline);
      this.form.reset({ ...editorValues(operation.baseline), ...operation.request });
    }
  }

  private resetEditor(): void {
    this.form.reset();
    this.editor.set(null);
    this.submitted.set(false);
  }

  private canMutate(): boolean {
    return !!this.mutations?.session() && !this.mutations.blocked() && !this.mutations.state();
  }

  private eventTrigger(event?: Event): HTMLElement | undefined {
    return (event as SubmitEvent | undefined)?.submitter ??
      (event?.currentTarget as HTMLElement | null) ?? (this.document.activeElement as HTMLElement | undefined);
  }

  private focusLater(target: () => HTMLElement | undefined): void {
    setTimeout(() => {
      if (this.destroyRef.destroyed) return;
      const element = target();
      (element?.isConnected ? element : this.pageTitle?.nativeElement)?.focus();
    });
  }
}
