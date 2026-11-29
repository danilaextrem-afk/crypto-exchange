import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { ApiError } from '../api/client';
import type { PublicConfig, StaffRole, UserSettings, UserView } from '../api/contracts';
import { api, onSessionExpired } from '../api/runtime';
import type { PasskeyAssertionJson } from '../api/passkeyTypes';
import { claimLocalData, forgetLocalData } from './localData';

/** Local per-account data follows its owner. A storage failure never blocks sign-in; the next sign-in tries again. */
const claimLocal = (userId: string): Promise<void> => claimLocalData(userId).catch(() => undefined);

export type AuthState =
  | { readonly status: 'loading' }
  /** A session exists but the server can not be reached: do not throw the user out. */
  | { readonly status: 'offline' }
  | { readonly status: 'signedOut'; readonly reason: 'expired' | null }
  | { readonly status: 'signedIn'; readonly user: UserView; readonly settings: UserSettings; /** Final release: staff roles (empty for everybody else). */ readonly roles: readonly StaffRole[] };

interface AuthContextValue {
  readonly state: AuthState;
  /** Public server configuration (pairs, data mode, features); null until loaded. */
  readonly config: PublicConfig | null;
  readonly configError: ApiError | null;
  readonly configured: boolean;
  signIn(email: string, password: string): Promise<void>;
  /** Final release: the second step after MFA_REQUIRED. */
  completeMfa(challenge: string, code: string): Promise<void>;
  /** Passkeys (website): sign-in without a password, or the second step with a passkey instead of the code. */
  signInWithPasskey(assertion: PasskeyAssertionJson): Promise<void>;
  completeMfaWithPasskey(challenge: string, assertion: PasskeyAssertionJson): Promise<void>;
  signUp(email: string, password: string, displayName?: string): Promise<void>;
  signOut(): Promise<void>;
  signOutEverywhere(): Promise<void>;
  retry(): Promise<void>;
  updateSettings(patch: Partial<UserSettings>): Promise<void>;
  updateProfile(displayName: string): Promise<void>;
  changePassword(current: string, next: string): Promise<void>;
  deleteAccount(password: string): Promise<void>;
  reloadConfig(): Promise<void>;
  /** Confirms the e-mail with the code from the letter and refreshes the user. */
  verifyEmail(code: string): Promise<void>;
  /** Re-reads the signed-in user (e.g. after confirming the e-mail on another device). */
  refreshUser(): Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);
const RECONNECT_DELAY_MS = 5_000;

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: 'loading' });
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [configError, setConfigError] = useState<ApiError | null>(null);
  const mounted = useRef(true);
  const restoring = useRef(false);

  const reloadConfig = useCallback(async () => {
    try {
      const next = await api.config();
      if (!mounted.current) return;
      setConfig(next);
      setConfigError(null);
    } catch (error) {
      if (mounted.current) setConfigError(error instanceof ApiError ? error : new ApiError('NETWORK', 'Network error', 0));
    }
  }, []);

  const restore = useCallback(async (showLoading = true) => {
    if (restoring.current) return;
    restoring.current = true;
    if (showLoading) setState({ status: 'loading' });
    void reloadConfig();
    try {
      if (!api.configured || !(await api.hasSession())) {
        if (mounted.current) setState({ status: 'signedOut', reason: null });
        return;
      }
      const me = await api.me();
      await claimLocal(me.user.id);
      if (mounted.current) setState({ status: 'signedIn', user: me.user, settings: me.settings, roles: me.roles ?? [] });
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof ApiError && error.status === 401 && error.code === 'UNAUTHORIZED') {
        setState({ status: 'signedOut', reason: 'expired' });
      } else {
        setState({ status: 'offline' });
      }
    } finally {
      restoring.current = false;
    }
  }, [reloadConfig]);

  useEffect(() => {
    mounted.current = true;
    void restore();
    const off = onSessionExpired(() => setState({ status: 'signedOut', reason: 'expired' }));
    return () => {
      mounted.current = false;
      off();
    };
  }, [restore]);

  useEffect(() => {
    if (state.status !== 'offline') return;
    const timer = setTimeout(() => void restore(false), RECONNECT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [state, restore]);

  useEffect(() => {
    if (!api.configured || configError === null || state.status === 'offline' || state.status === 'loading') return;
    const timer = setTimeout(() => void reloadConfig(), RECONNECT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [configError, reloadConfig, state.status]);

  const value = useMemo<AuthContextValue>(() => {
    const signedIn = (user: UserView, settings: UserSettings, roles: readonly StaffRole[] = []) => setState({ status: 'signedIn', user, settings, roles });
    const current = () => (state.status === 'signedIn' ? state : null);
    return {
      state,
      config,
      configError,
      configured: api.configured,
      async signIn(email, password) {
        const { user } = await api.login(email, password);
        const me = await api.me();
        await claimLocal(user.id);
        signedIn(user, me.settings, me.roles ?? []);
      },
      async completeMfa(challenge, code) {
        const { user } = await api.loginMfa(challenge, code);
        const me = await api.me();
        await claimLocal(user.id);
        signedIn(user, me.settings, me.roles ?? []);
      },
      async signInWithPasskey(assertion) {
        const { user } = await api.loginPasskey(assertion);
        const me = await api.me();
        await claimLocal(user.id);
        signedIn(user, me.settings, me.roles ?? []);
      },
      async completeMfaWithPasskey(challenge, assertion) {
        const { user } = await api.loginMfaPasskey(challenge, assertion);
        const me = await api.me();
        await claimLocal(user.id);
        signedIn(user, me.settings, me.roles ?? []);
      },
      async signUp(email, password, displayName) {
        const { user } = await api.register(email, password, displayName);
        const me = await api.me();
        await claimLocal(user.id);
        signedIn(user, me.settings, me.roles ?? []);
      },
      async signOut() {
        try {
          await api.logout();
        } finally {
          setState({ status: 'signedOut', reason: null });
        }
      },
      async signOutEverywhere() {
        try {
          await api.logoutAll();
        } finally {
          setState({ status: 'signedOut', reason: null });
        }
      },
      retry: restore,
      async updateSettings(patch) {
        const now = current();
        if (now === null) return;
        signedIn(now.user, { ...now.settings, ...patch }, now.roles); // optimistic
        try {
          const settings = await api.updateSettings(patch);
          signedIn(now.user, settings, now.roles);
        } catch (error) {
          signedIn(now.user, now.settings, now.roles); // roll back
          throw error;
        }
      },
      async updateProfile(displayName) {
        const now = current();
        const user = await api.updateProfile(displayName);
        if (now !== null) signedIn(user, now.settings, now.roles);
      },
      async changePassword(currentPassword, nextPassword) {
        await api.changePassword(currentPassword, nextPassword);
      },
      async deleteAccount(password) {
        await api.deleteAccount(password);
        await forgetLocalData().catch(() => undefined); // the account is gone: so is its data on this device
        setState({ status: 'signedOut', reason: null });
      },
      reloadConfig,
      async verifyEmail(code) {
        await api.verifyEmail(code);
        const me = await api.me();
        signedIn(me.user, me.settings, me.roles ?? []);
      },
      async refreshUser() {
        const me = await api.me();
        signedIn(me.user, me.settings, me.roles ?? []);
      },
    };
  }, [state, config, configError, restore, reloadConfig]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (value === null) throw new Error('useAuth must be used inside <AuthProvider>');
  return value;
}

/** Settings of the signed-in user (defaults while signed out). */
export function useSettings(): UserSettings {
  const { state } = useAuth();
  return state.status === 'signedIn' ? state.settings : { hideBalances: false, confirmOrders: true, notifyOrderFills: true, deviceNotifications: true, notifyMarketMoves: false };
}
