import { DOCUMENT } from '@angular/common';
import { computed, inject, Injectable, signal } from '@angular/core';
import { Router } from '@angular/router';

import { AUTH_CONFIG } from './auth-config';
import { OIDC_CLIENT_FACTORY, OidcClient, OidcUser } from './oidc-client';

export type AuthStatus = 'checking' | 'local' | 'authenticated' | 'unauthenticated' | 'error';

const DEFAULT_ADMIN_RETURN_URL = '/admin/inicio';

export function normalizeAdminReturnUrl(value: unknown): string {
  if (typeof value !== 'string') {
    return DEFAULT_ADMIN_RETURN_URL;
  }

  const path = value.split(/[?#]/, 1)[0];
  if ((path !== '/admin' && !path.startsWith('/admin/')) || path === '/admin/login') {
    return DEFAULT_ADMIN_RETURN_URL;
  }

  return value;
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly config = inject(AUTH_CONFIG);
  private readonly clientFactory = inject(OIDC_CLIENT_FACTORY);
  private readonly document = inject(DOCUMENT);
  private readonly router = inject(Router);
  private readonly currentUser = signal<OidcUser | null>(null);
  private readonly authStatus = signal<AuthStatus>('checking');
  private readonly authError = signal<string | null>(null);
  private readonly sessionIdentity = signal<object | null>(null);
  private sessionGeneration = 0;
  private signingOut = false;

  private client: OidcClient | null = null;
  private clientPromise: Promise<OidcClient> | null = null;
  private initializePromise: Promise<void> | null = null;

  readonly mode = this.config.mode;
  // Promotion requests bind to this in-memory identity across asynchronous token reads.
  readonly adminSession = this.sessionIdentity.asReadonly();
  readonly status = this.authStatus.asReadonly();
  readonly errorMessage = this.authError.asReadonly();
  readonly isAuthenticated = computed(
    () => this.authStatus() === 'authenticated' && this.currentUser() !== null
  );
  readonly isCognitoMode = this.mode === 'cognito';

  initialize(): Promise<void> {
    if (!this.initializePromise) {
      this.initializePromise = this.initializeInternal();
    }

    return this.initializePromise;
  }

  async login(returnUrl: string): Promise<void> {
    if (!this.isCognitoMode) {
      return;
    }

    this.authError.set(null);

    try {
      const client = await this.getClient();
      await client.signinRedirect({
        state: { returnUrl: normalizeAdminReturnUrl(returnUrl) }
      });
    } catch {
      this.authStatus.set('error');
      this.authError.set(
        'No fue posible iniciar sesión. Revisa la configuración de Cognito e intenta de nuevo.'
      );
    }
  }

  async logout(): Promise<void> {
    this.signingOut = true;
    this.endSession();
    this.authError.set(null);
    this.authStatus.set(this.isCognitoMode ? 'unauthenticated' : 'local');

    const client = this.client;
    if (client) {
      try {
        await client.removeUser();
      } catch {
        // The in-memory state is still cleared even if browser storage is unavailable.
      }
    }

    if (this.isCognitoMode && client) {
      try {
        await client.signoutRedirect();
      } catch {
        this.authStatus.set('error');
        this.authError.set(
          'La sesión local se cerró, pero no fue posible cerrar la sesión de Cognito.'
        );
      }
    }
    this.signingOut = false;
  }

  async getToken(): Promise<string | null> {
    const user = await this.readSessionUser();
    return user?.access_token || user?.id_token || null;
  }

  async getAccessToken(): Promise<string | null> {
    const user = await this.readSessionUser();
    return user?.access_token || null;
  }

  private async readSessionUser(): Promise<OidcUser | null> {
    const generation = this.sessionGeneration;
    await this.initialize();
    if (!this.isCognitoMode || !this.client || this.signingOut || generation !== this.sessionGeneration) {
      return null;
    }

    try {
      const user = await this.client.getUser();
      if (this.signingOut || generation !== this.sessionGeneration) return null;
      if (!this.isValidUser(user)) {
        await this.clearInvalidUser();
        return null;
      }

      this.setSessionUser(user);
      this.authStatus.set('authenticated');
      return user;
    } catch {
      if (generation === this.sessionGeneration) await this.clearInvalidUser();
      return null;
    }
  }

  private setSessionUser(user: OidcUser): void {
    const previous = this.currentUser();
    if (!previous || previous.access_token !== user.access_token || previous.id_token !== user.id_token) {
      this.sessionIdentity.set({});
    }
    this.currentUser.set(user);
  }

  private endSession(): void {
    this.sessionGeneration++;
    this.sessionIdentity.set(null);
    this.currentUser.set(null);
  }

  private async initializeInternal(): Promise<void> {
    if (!this.isCognitoMode) {
      this.authStatus.set('local');
      return;
    }

    const generation = this.sessionGeneration;
    let authorizationState: unknown;
    let hasAuthorizationResponse = false;

    try {
      const client = await this.getClient();
      client.events.addAccessTokenExpired(() => {
        this.handleAccessTokenExpired(client);
      });

      const authorizationResponse = await this.getAuthorizationResponse(client);
      hasAuthorizationResponse = authorizationResponse !== null;
      authorizationState = authorizationResponse?.userState;

      const user = hasAuthorizationResponse
        ? await client.signinRedirectCallback(this.document.location.href)
        : await client.getUser();

      if (generation !== this.sessionGeneration) return;
      if (!this.isValidUser(user)) {
        await this.clearInvalidUser();
        return;
      }

      this.setSessionUser(user);
      this.authStatus.set('authenticated');
      this.authError.set(null);

      if (hasAuthorizationResponse) {
        this.finishAuthorizationRedirect(user.state);
      }
    } catch {
      if (generation !== this.sessionGeneration) return;
      await this.clearInvalidUser();
      if (hasAuthorizationResponse) {
        this.finishFailedAuthorizationRedirect(authorizationState);
      }
      this.authStatus.set('error');
      this.authError.set(
        'La sesión no es válida o no pudo completarse. Inicia sesión nuevamente.'
      );
    }
  }

  private async getClient(): Promise<OidcClient> {
    if (this.client) {
      return this.client;
    }

    if (this.clientPromise) {
      return this.clientPromise;
    }

    const { authority, clientId, hostedUiDomain } = this.config.cognito;
    if (!authority || !clientId || !hostedUiDomain) {
      throw new Error('Cognito no está configurado.');
    }

    this.clientPromise = this.clientFactory(this.config);

    try {
      this.client = await this.clientPromise;
      return this.client;
    } finally {
      this.clientPromise = null;
    }
  }

  private async getAuthorizationResponse(
    client: OidcClient
  ): Promise<{ userState: unknown } | null> {
    const search = new URLSearchParams(this.document.location.search);
    const state = search.get('state');
    if ((!search.has('code') && !search.has('error')) || !state) {
      return null;
    }

    return client.readSigninRequestState(state);
  }

  private handleAccessTokenExpired(client: OidcClient): void {
    this.endSession();
    this.authStatus.set('unauthenticated');

    void client.removeUser().catch(() => undefined);

    const returnUrl = this.router.url;
    const path = returnUrl.split(/[?#]/, 1)[0];
    if (path !== '/admin' && !path.startsWith('/admin/')) {
      return;
    }

    if (path === '/admin/login') {
      return;
    }

    void this.router
      .navigate(['/admin/login'], {
        queryParams: { returnUrl: normalizeAdminReturnUrl(returnUrl) },
        replaceUrl: true
      })
      .catch(() => undefined);
  }

  private isValidUser(user: OidcUser | null): user is OidcUser {
    return Boolean(user && user.expired === false && (user.access_token || user.id_token));
  }

  private async clearInvalidUser(): Promise<void> {
    this.endSession();
    this.authStatus.set('unauthenticated');
    if (this.client) {
      try {
        await this.client.removeUser();
      } catch {
        // Invalid persisted state is treated as signed out even when cleanup fails.
      }
    }
  }

  private finishAuthorizationRedirect(state: unknown): void {
    const returnUrl =
      typeof state === 'object' && state !== null && 'returnUrl' in state
        ? normalizeAdminReturnUrl((state as { returnUrl: unknown }).returnUrl)
        : DEFAULT_ADMIN_RETURN_URL;
    const baseUrl = new URL(this.document.baseURI);
    const cleanUrl = `${baseUrl.pathname}${baseUrl.search}#${returnUrl}`;

    this.document.defaultView?.history.replaceState({}, '', cleanUrl);
  }

  private finishFailedAuthorizationRedirect(state: unknown): void {
    const returnUrl =
      typeof state === 'object' && state !== null && 'returnUrl' in state
        ? normalizeAdminReturnUrl((state as { returnUrl: unknown }).returnUrl)
        : DEFAULT_ADMIN_RETURN_URL;
    const baseUrl = new URL(this.document.baseURI);
    const query = new URLSearchParams({ returnUrl });
    const cleanUrl = `${baseUrl.pathname}${baseUrl.search}#/admin/login?${query}`;

    this.document.defaultView?.history.replaceState({}, '', cleanUrl);
  }
}
