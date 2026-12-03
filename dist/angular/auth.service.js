import { Injectable, inject, signal, computed } from '@angular/core';
import { KitThemeService, normalizeKitUserPreferences, notifyActiveThemeService, } from './theme.service.js';
import * as i0 from "@angular/core";
export const KIT_DEGRADED_HEADER = 'X-Kit-Degraded';
export const KIT_SNAPSHOT_TIMESTAMP_HEADER = 'X-Kit-Snapshot-Timestamp';
const DEFAULT_CACHED_AUTH_STORAGE_KEY = 'kit_auth_cached_session_v1';
function isPlaceholderUserLabel(val, realUsername) {
    if (typeof val !== 'string')
        return false;
    if (val.trim().toLowerCase() !== 'user')
        return false;
    return !realUsername || realUsername.trim().toLowerCase() !== 'user';
}
export function readCachedKitAuthSnapshot(storageKey = DEFAULT_CACHED_AUTH_STORAGE_KEY) {
    if (typeof localStorage === 'undefined')
        return null;
    try {
        const raw = localStorage.getItem(storageKey);
        if (!raw)
            return null;
        const parsed = JSON.parse(raw);
        if (!parsed ||
            typeof parsed !== 'object' ||
            !parsed.user ||
            typeof parsed.user !== 'object' ||
            typeof parsed.user.id !== 'number' ||
            typeof parsed.user.username !== 'string') {
            return null;
        }
        if (parsed.user.username.trim().toLowerCase() === 'user') {
            clearCachedKitAuthSnapshot(storageKey);
            return null;
        }
        const sanitizedUser = isPlaceholderUserLabel(parsed.user.displayName, parsed.user.username)
            ? { ...parsed.user, displayName: null }
            : parsed.user;
        return {
            user: sanitizedUser,
            accountHubUrl: typeof parsed.accountHubUrl === 'string' ? parsed.accountHubUrl : null,
            oidcIssuer: typeof parsed.oidcIssuer === 'string' ? parsed.oidcIssuer : null,
            oidcClientId: typeof parsed.oidcClientId === 'string' ? parsed.oidcClientId : null,
            updatedAt: typeof parsed.updatedAt === 'number' &&
                Number.isFinite(parsed.updatedAt)
                ? parsed.updatedAt
                : Date.now(),
        };
    }
    catch {
        return null;
    }
}
export function writeCachedKitAuthSnapshot(snapshot, storageKey = DEFAULT_CACHED_AUTH_STORAGE_KEY) {
    if (typeof localStorage === 'undefined')
        return;
    try {
        localStorage.setItem(storageKey, JSON.stringify(snapshot));
    }
    catch {
        // Ignore storage quota / privacy mode errors
    }
}
export function clearCachedKitAuthSnapshot(storageKey = DEFAULT_CACHED_AUTH_STORAGE_KEY) {
    if (typeof localStorage === 'undefined')
        return;
    try {
        localStorage.removeItem(storageKey);
    }
    catch {
        // Ignore storage errors
    }
}
export function mergeDegradedUserProfile(incoming, cached) {
    const sanitizedIncomingDisplay = isPlaceholderUserLabel(incoming.displayName, incoming.username)
        ? null
        : incoming.displayName;
    if (!cached || cached.id !== incoming.id) {
        return sanitizedIncomingDisplay === incoming.displayName
            ? incoming
            : { ...incoming, displayName: sanitizedIncomingDisplay };
    }
    const merged = {
        ...cached,
        ...incoming,
        displayName: sanitizedIncomingDisplay,
    };
    if ((!sanitizedIncomingDisplay ||
        sanitizedIncomingDisplay === incoming.username) &&
        cached.displayName &&
        !isPlaceholderUserLabel(cached.displayName, incoming.username)) {
        merged.displayName = cached.displayName;
    }
    if ((incoming.bio === undefined || incoming.bio === null) && cached.bio) {
        merged.bio = cached.bio;
    }
    if (incoming.isPublic === false && cached.isPublic === true) {
        merged.isPublic = cached.isPublic;
    }
    if (!incoming.email && cached.email) {
        merged.email = cached.email;
    }
    if (!incoming.homeRegion && cached.homeRegion) {
        merged.homeRegion = cached.homeRegion;
    }
    if ((!incoming.createdAt || incoming.createdAt === new Date(0).toISOString()) &&
        cached.createdAt) {
        merged.createdAt = cached.createdAt;
    }
    return merged;
}
const SSO_ATTEMPT_KEY_PREFIX = 'kit_sso_attempt_';
const SSO_ATTEMPT_COOLDOWN_MS = 300_000;
const DEFAULT_FOCUS_RECHECK_COOLDOWN_MS = 60_000;
const ssoCheckedInMemory = new Set();
function getSsoAttemptStorageKey(clientId) {
    return `${SSO_ATTEMPT_KEY_PREFIX}${clientId || 'default'}`;
}
function hasAsciiControlChars(value) {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f)
            return true;
    }
    return false;
}
export function sanitizeClientReturnToPath(raw, defaultPath = '/') {
    if (!raw || typeof raw !== 'string')
        return defaultPath;
    const trimmed = raw.trim();
    if (!trimmed.startsWith('/') ||
        trimmed.startsWith('//') ||
        trimmed.includes('\\') ||
        hasAsciiControlChars(trimmed) ||
        /^\/%5c/i.test(trimmed)) {
        return defaultPath;
    }
    try {
        const origin = typeof window !== 'undefined' && window.location?.origin
            ? window.location.origin
            : 'https://app.local';
        const parsed = new URL(trimmed, origin);
        if (parsed.origin !== origin ||
            !parsed.pathname.startsWith('/') ||
            parsed.pathname.startsWith('//') ||
            parsed.pathname.includes('\\')) {
            return defaultPath;
        }
        return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    catch {
        return defaultPath;
    }
}
export function consumeSilentSsoCallbackParam(clientId) {
    if (typeof window === 'undefined' || !window.location) {
        return false;
    }
    const search = window.location.search || '';
    if (!search.includes('sso=checked') && !search.includes('sso=none')) {
        return false;
    }
    markSilentSsoAttempt(clientId);
    try {
        const url = new URL(window.location.href);
        url.searchParams.delete('sso');
        const cleanUrl = url.pathname +
            (url.search ? url.search : '') +
            (url.hash ? url.hash : '');
        if (typeof window.history !== 'undefined' &&
            typeof window.history.replaceState === 'function') {
            window.history.replaceState(window.history.state, '', cleanUrl);
        }
    }
    catch {
        // Ignore URL/history cleanup errors
    }
    return true;
}
export function shouldAttemptSilentSso(clientId) {
    if (consumeSilentSsoCallbackParam(clientId)) {
        return false;
    }
    if (typeof window !== 'undefined' && window.location) {
        const search = window.location.search || '';
        if (search.includes('account=missing') || search.includes('auth_error=')) {
            return false;
        }
    }
    const key = getSsoAttemptStorageKey(clientId);
    if (ssoCheckedInMemory.has(key)) {
        return false;
    }
    if (typeof sessionStorage !== 'undefined') {
        try {
            const raw = sessionStorage.getItem(key);
            if (raw) {
                const ts = Number(raw);
                if (!Number.isNaN(ts) && Date.now() - ts < SSO_ATTEMPT_COOLDOWN_MS) {
                    return false;
                }
            }
        }
        catch {
            // Ignore storage errors
        }
    }
    return true;
}
export function markSilentSsoAttempt(clientId) {
    const key = getSsoAttemptStorageKey(clientId);
    ssoCheckedInMemory.add(key);
    if (typeof sessionStorage !== 'undefined') {
        try {
            sessionStorage.setItem(key, String(Date.now()));
        }
        catch {
            // Ignore storage errors
        }
    }
}
export function clearSilentSsoAttempt(clientId) {
    const key = getSsoAttemptStorageKey(clientId);
    ssoCheckedInMemory.delete(key);
    if (!clientId) {
        ssoCheckedInMemory.clear();
    }
    if (typeof sessionStorage !== 'undefined') {
        try {
            sessionStorage.removeItem(key);
        }
        catch {
            // Ignore storage errors
        }
    }
}
export function getCurrentReturnToPath(defaultPath = '/') {
    if (typeof window !== 'undefined' && window.location) {
        try {
            const url = new URL(window.location.href);
            url.searchParams.delete('sso');
            const combined = (url.pathname || '/') +
                (url.search ? url.search : '') +
                (url.hash ? url.hash : '');
            return sanitizeClientReturnToPath(combined, defaultPath);
        }
        catch {
            const combined = (window.location.pathname || '/') +
                (window.location.search || '') +
                (window.location.hash || '');
            return sanitizeClientReturnToPath(combined, defaultPath);
        }
    }
    return defaultPath;
}
/**
 * Queries the OIDC Account Server's `/api/auth/status` endpoint with credentials
 * to check if an upstream identity session is active and authorized for `oidcClientId`.
 */
export async function checkUpstreamOidcStatus(oidcIssuer, oidcClientId) {
    if (typeof fetch !== 'function' || !oidcIssuer) {
        return {
            reachable: false,
            authenticated: false,
            authorized: false,
            user: null,
        };
    }
    try {
        const base = oidcIssuer.replace(/\/+$/, '');
        const statusUrl = oidcClientId
            ? `${base}/api/auth/status?client_id=${encodeURIComponent(oidcClientId)}`
            : `${base}/api/auth/status`;
        const res = await fetch(statusUrl, {
            method: 'GET',
            credentials: 'include',
            cache: 'no-store',
            headers: { Accept: 'application/json' },
        });
        if (!res.ok) {
            return {
                reachable: false,
                authenticated: false,
                authorized: false,
                user: null,
            };
        }
        const data = (await res.json().catch(() => null));
        if (!data) {
            return {
                reachable: false,
                authenticated: false,
                authorized: false,
                user: null,
            };
        }
        const authenticated = Boolean(data.authenticated && data.user);
        const authorized = authenticated
            ? data.authorized !== undefined
                ? Boolean(data.authorized)
                : true
            : false;
        const rawPrefs = data.user?.preferences ?? data.preferences;
        const normalizedPrefs = normalizeKitUserPreferences(rawPrefs);
        const hasPrefs = Object.keys(normalizedPrefs).length > 0;
        if (authenticated && authorized) {
            notifyActiveThemeService({
                issuerUrl: base,
                clientId: oidcClientId ?? null,
                authenticated: true,
                preferences: normalizedPrefs,
            });
        }
        else {
            notifyActiveThemeService({
                issuerUrl: null,
                authenticated: false,
            });
        }
        let userObj = null;
        if (authenticated && data.user) {
            const { preferences: rawUserPrefs, ...restUser } = data.user;
            userObj = {
                ...restUser,
                ...(rawUserPrefs !== undefined || hasPrefs
                    ? { preferences: normalizedPrefs }
                    : {}),
            };
        }
        return {
            reachable: true,
            authenticated,
            authorized,
            cookiePresent: typeof data.cookiePresent === 'boolean'
                ? data.cookiePresent
                : undefined,
            ...(data.loggedOut !== undefined
                ? { loggedOut: Boolean(data.loggedOut) }
                : {}),
            ...(data.degraded === true ? { degraded: true } : {}),
            ...(typeof data.snapshotTimestamp === 'string' && data.snapshotTimestamp
                ? { snapshotTimestamp: data.snapshotTimestamp }
                : {}),
            ...(hasPrefs ? { preferences: normalizedPrefs } : {}),
            user: userObj,
        };
    }
    catch {
        return {
            reachable: false,
            authenticated: false,
            authorized: false,
            user: null,
        };
    }
}
export class KitAuthService {
    constructor() {
        this.currentUser = signal(null, /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "currentUser" }] : /* istanbul ignore next */ []));
        this.authInitialized = signal(false, /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "authInitialized" }] : /* istanbul ignore next */ []));
        this.isAutoSigningIn = signal(false, /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "isAutoSigningIn" }] : /* istanbul ignore next */ []));
        this.isProvisioned = signal(true, /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "isProvisioned" }] : /* istanbul ignore next */ []));
        this.unprovisionedEmail = signal(null, /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "unprovisionedEmail" }] : /* istanbul ignore next */ []));
        this.accountHubUrl = signal(null, /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "accountHubUrl" }] : /* istanbul ignore next */ []));
        this.oidcIssuer = signal(null, /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "oidcIssuer" }] : /* istanbul ignore next */ []));
        this.oidcClientId = signal(null, /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "oidcClientId" }] : /* istanbul ignore next */ []));
        this.isDegraded = signal(false, /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "isDegraded" }] : /* istanbul ignore next */ []));
        this.degradedMode = signal(null, /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "degradedMode" }] : /* istanbul ignore next */ []));
        this.degradedSnapshotTimestamp = signal(null, /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "degradedSnapshotTimestamp" }] : /* istanbul ignore next */ []));
        this.isLoading = computed(() => !this.authInitialized() || this.isAutoSigningIn(), /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "isLoading" }] : /* istanbul ignore next */ []));
        this.isAuthenticated = computed(() => this.currentUser() !== null, /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "isAuthenticated" }] : /* istanbul ignore next */ []));
        this.isAdmin = computed(() => this.currentUser()?.role === 'admin', /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "isAdmin" }] : /* istanbul ignore next */ []));
        this.userEmail = computed(() => this.currentUser()?.email ?? null, /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "userEmail" }] : /* istanbul ignore next */ []));
        this.username = computed(() => this.currentUser()?.username ?? null, /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "username" }] : /* istanbul ignore next */ []));
        this.displayName = computed(() => this.currentUser()?.displayName || this.currentUser()?.username || null, /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "displayName" }] : /* istanbul ignore next */ []));
        this.bio = computed(() => this.currentUser()?.bio ?? null, /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "bio" }] : /* istanbul ignore next */ []));
        this.isPublic = computed(() => this.currentUser()?.isPublic ?? false, /* @ts-ignore */
        ...(ngDevMode ? [{ debugName: "isPublic" }] : /* istanbul ignore next */ []));
        this.authLoadPromise = null;
        this.lastUpstreamCheckMs = 0;
        this.sessionEpoch = 0;
        this.cleanupCallbacks = [];
        try {
            inject(KitThemeService, { optional: true });
        }
        catch {
            // Ignore when constructed outside an Angular DI context in unit tests
        }
        this.authLoadPromise = this.checkSession();
        this.registerUpstreamSessionLifecycleListeners();
    }
    ngOnDestroy() {
        for (const fn of this.cleanupCallbacks) {
            fn();
        }
        this.cleanupCallbacks.length = 0;
    }
    registerUpstreamSessionLifecycleListeners() {
        if (typeof window === 'undefined' || typeof document === 'undefined') {
            return;
        }
        const triggerCheck = (force = false) => {
            const now = Date.now();
            if (!force &&
                now - this.lastUpstreamCheckMs < DEFAULT_FOCUS_RECHECK_COOLDOWN_MS) {
                return;
            }
            void this.checkSession();
        };
        if (typeof document.addEventListener === 'function') {
            const onVisibilityChange = () => {
                if (document.visibilityState === 'visible') {
                    triggerCheck(false);
                }
            };
            document.addEventListener('visibilitychange', onVisibilityChange);
            this.cleanupCallbacks.push(() => document.removeEventListener('visibilitychange', onVisibilityChange));
        }
        if (typeof window.addEventListener === 'function') {
            const onFocus = () => {
                triggerCheck(false);
            };
            const onPageShow = (event) => {
                if (event.persisted) {
                    triggerCheck(true);
                }
            };
            const onOnline = () => {
                if (this.isDegraded()) {
                    triggerCheck(true);
                }
            };
            const onOffline = () => {
                if (this.currentUser()) {
                    this.isDegraded.set(true);
                    this.degradedMode.set('offline');
                }
            };
            window.addEventListener('focus', onFocus);
            window.addEventListener('pageshow', onPageShow);
            window.addEventListener('online', onOnline);
            window.addEventListener('offline', onOffline);
            this.cleanupCallbacks.push(() => {
                window.removeEventListener('focus', onFocus);
                window.removeEventListener('pageshow', onPageShow);
                window.removeEventListener('online', onOnline);
                window.removeEventListener('offline', onOffline);
            });
        }
    }
    restoreSessionFromOfflineCache(mode = 'offline', snapshotTs) {
        const cached = readCachedKitAuthSnapshot();
        const preserved = this.currentUser() ?? cached?.user ?? null;
        if (preserved) {
            if (!this.currentUser() && cached) {
                this.currentUser.set(cached.user);
                this.accountHubUrl.set(cached.accountHubUrl);
                this.oidcIssuer.set(cached.oidcIssuer);
                this.oidcClientId.set(cached.oidcClientId);
            }
            this.isDegraded.set(true);
            this.degradedMode.set(mode);
            this.degradedSnapshotTimestamp.set(snapshotTs ??
                (cached ? new Date(cached.updatedAt).toISOString() : null));
            this.isProvisioned.set(true);
            this.unprovisionedEmail.set(null);
        }
        else {
            this.currentUser.set(null);
            this.isDegraded.set(false);
            this.degradedMode.set(null);
            this.degradedSnapshotTimestamp.set(null);
        }
    }
    async ensureAuthLoaded() {
        if (this.authInitialized())
            return;
        if (!this.authLoadPromise) {
            this.authLoadPromise = this.checkSession();
        }
        await this.authLoadPromise;
    }
    async checkSession() {
        this.lastUpstreamCheckMs = Date.now();
        const epoch = ++this.sessionEpoch;
        try {
            const response = await fetch('/api/auth/me', {
                credentials: 'same-origin',
                cache: 'no-store',
                headers: {
                    Accept: 'application/json',
                    'Cache-Control': 'no-cache',
                },
            });
            if (epoch !== this.sessionEpoch)
                return;
            if (!response.ok) {
                if (response.status === 401) {
                    clearCachedKitAuthSnapshot();
                    this.currentUser.set(null);
                    this.isDegraded.set(false);
                    this.degradedMode.set(null);
                    this.degradedSnapshotTimestamp.set(null);
                    return;
                }
                const headerTs = response.headers?.get?.(KIT_SNAPSHOT_TIMESTAMP_HEADER) || null;
                this.restoreSessionFromOfflineCache('offline', headerTs);
                return;
            }
            const data = (await response.json());
            if (epoch !== this.sessionEpoch)
                return;
            if (typeof data.accountHubUrl === 'string' && data.accountHubUrl) {
                this.accountHubUrl.set(data.accountHubUrl);
            }
            else {
                this.accountHubUrl.set(null);
            }
            if (typeof data.oidcIssuer === 'string' && data.oidcIssuer) {
                this.oidcIssuer.set(data.oidcIssuer);
            }
            else {
                this.oidcIssuer.set(null);
            }
            if (typeof data.oidcClientId === 'string' && data.oidcClientId) {
                this.oidcClientId.set(data.oidcClientId);
            }
            else {
                this.oidcClientId.set(null);
            }
            if (data.authenticated && data.user) {
                this.isAutoSigningIn.set(false);
                const u = data.user;
                const cachedSnapshot = readCachedKitAuthSnapshot();
                const existingOrCachedUser = this.currentUser() ?? cachedSnapshot?.user ?? null;
                const existingValidUsername = existingOrCachedUser?.username &&
                    existingOrCachedUser.username.trim().toLowerCase() !== 'user'
                    ? existingOrCachedUser.username
                    : null;
                const rawUsername = typeof u.username === 'string' && u.username.trim().length > 0
                    ? u.username.trim()
                    : '';
                const fallbackUsername = rawUsername ||
                    (u.email ? u.email.split('@')[0] : '') ||
                    existingValidUsername ||
                    'user';
                const rawDisplayName = typeof u.displayName === 'string' && u.displayName.trim().length > 0
                    ? u.displayName.trim()
                    : null;
                const sanitizedDisplayName = isPlaceholderUserLabel(rawDisplayName, fallbackUsername)
                    ? null
                    : rawDisplayName;
                const normalizedUser = {
                    ...u,
                    id: typeof u.id === 'number' ? u.id : 1,
                    email: u.email ?? null,
                    username: fallbackUsername,
                    role: u.role === 'admin' ? 'admin' : 'user',
                    isPublic: typeof u.isPublic === 'boolean' ? u.isPublic : false,
                    displayName: sanitizedDisplayName,
                    bio: u.bio ?? null,
                };
                const headerDegraded = response.headers?.get?.(KIT_DEGRADED_HEADER) || null;
                const headerSnapshotTs = response.headers?.get?.(KIT_SNAPSHOT_TIMESTAMP_HEADER) || null;
                const isDegradedResp = Boolean(data.degraded || headerDegraded);
                const snapshotTs = (typeof data.snapshotTimestamp === 'string' && data.snapshotTimestamp
                    ? data.snapshotTimestamp
                    : null) ?? headerSnapshotTs;
                const finalUser = isDegradedResp
                    ? mergeDegradedUserProfile(normalizedUser, existingOrCachedUser)
                    : normalizedUser;
                this.currentUser.set(finalUser);
                if (finalUser.username.trim().toLowerCase() !== 'user') {
                    writeCachedKitAuthSnapshot({
                        user: finalUser,
                        accountHubUrl: this.accountHubUrl(),
                        oidcIssuer: this.oidcIssuer(),
                        oidcClientId: this.oidcClientId(),
                        updatedAt: isDegradedResp && cachedSnapshot?.updatedAt
                            ? cachedSnapshot.updatedAt
                            : Date.now(),
                    });
                }
                this.isDegraded.set(isDegradedResp);
                this.degradedMode.set(isDegradedResp
                    ? data.degradedReason === 'offline'
                        ? 'offline'
                        : 'backup'
                    : null);
                this.degradedSnapshotTimestamp.set(isDegradedResp ? snapshotTs : null);
                this.isProvisioned.set(true);
                this.unprovisionedEmail.set(null);
                await this.verifyUpstreamOidcSession();
            }
            else {
                clearCachedKitAuthSnapshot();
                this.currentUser.set(null);
                this.isDegraded.set(false);
                this.degradedMode.set(null);
                this.degradedSnapshotTimestamp.set(null);
                if (data.provisioned === false) {
                    this.isProvisioned.set(false);
                    this.unprovisionedEmail.set(data.unprovisionedEmail ?? data.email ?? null);
                }
                else {
                    this.isProvisioned.set(true);
                    this.unprovisionedEmail.set(data.unprovisionedEmail ?? null);
                    await this.trySilentAutoSignIn();
                }
            }
        }
        catch {
            if (epoch === this.sessionEpoch) {
                this.restoreSessionFromOfflineCache('offline', null);
            }
        }
        finally {
            this.authInitialized.set(true);
        }
    }
    canAutoSignIn() {
        if (typeof window !== 'undefined' && window.location) {
            const path = window.location.pathname || '/';
            if (path.startsWith('/u/')) {
                return false;
            }
        }
        return shouldAttemptSilentSso(this.oidcClientId());
    }
    async trySilentAutoSignIn() {
        const issuer = this.oidcIssuer();
        const clientId = this.oidcClientId();
        if (!issuer || !this.canAutoSignIn()) {
            return false;
        }
        const status = await checkUpstreamOidcStatus(issuer, clientId);
        if (status.reachable && status.authenticated) {
            if (!status.authorized) {
                return false;
            }
            markSilentSsoAttempt(clientId);
            this.isAutoSigningIn.set(true);
            const returnTo = getCurrentReturnToPath('/');
            this.redirectTo(this.getLoginUrl(returnTo, { prompt: 'none' }));
            return true;
        }
        if (status.reachable &&
            status.cookiePresent === false &&
            !status.loggedOut) {
            markSilentSsoAttempt(clientId);
            this.isAutoSigningIn.set(true);
            const returnTo = getCurrentReturnToPath('/');
            this.redirectTo(this.getLoginUrl(returnTo, { prompt: 'none' }));
            return true;
        }
        return false;
    }
    /**
     * Verifies with the central OIDC Account Server (`/api/auth/status`) that the
     * user's upstream session is still active, authorized for this client, and
     * belongs to the same account.
     */
    async verifyUpstreamOidcSession() {
        const issuer = this.oidcIssuer();
        const clientId = this.oidcClientId();
        const localUser = this.currentUser();
        if (!issuer || !localUser)
            return;
        const status = await checkUpstreamOidcStatus(issuer, clientId);
        if (!status.reachable)
            return;
        if (!status.authenticated &&
            status.cookiePresent === false &&
            !status.loggedOut) {
            return;
        }
        if (!status.authenticated ||
            !status.user ||
            !status.authorized ||
            status.loggedOut) {
            await fetch('/api/auth/logout?silent=1', {
                method: 'POST',
                credentials: 'same-origin',
                cache: 'no-store',
            }).catch(() => null);
            clearCachedKitAuthSnapshot();
            this.currentUser.set(null);
            this.isDegraded.set(false);
            this.degradedMode.set(null);
            this.degradedSnapshotTimestamp.set(null);
            return;
        }
        if (!status.degraded && status.user) {
            const authoritativeUsername = status.user.username || localUser.username;
            const upstreamDisplayName = typeof status.user.displayName === 'string' &&
                status.user.displayName.trim().length > 0 &&
                !isPlaceholderUserLabel(status.user.displayName, authoritativeUsername)
                ? status.user.displayName.trim()
                : null;
            if (upstreamDisplayName &&
                (!localUser.displayName ||
                    isPlaceholderUserLabel(localUser.displayName, authoritativeUsername))) {
                const healedUser = {
                    ...localUser,
                    displayName: upstreamDisplayName,
                };
                this.currentUser.set(healedUser);
                writeCachedKitAuthSnapshot({
                    user: healedUser,
                    accountHubUrl: this.accountHubUrl(),
                    oidcIssuer: this.oidcIssuer(),
                    oidcClientId: this.oidcClientId(),
                    updatedAt: Date.now(),
                });
            }
        }
        if (status.degraded || this.isDegraded()) {
            return;
        }
        if ((status.user.username &&
            localUser.username &&
            status.user.username.toLowerCase() !==
                localUser.username.toLowerCase()) ||
            (status.user.role && status.user.role !== localUser.role)) {
            if (!shouldAttemptSilentSso(clientId)) {
                return;
            }
            markSilentSsoAttempt(clientId);
            const returnTo = getCurrentReturnToPath('/');
            this.redirectTo(this.getLoginUrl(returnTo, { prompt: 'none' }));
        }
    }
    getLoginUrl(returnTo = '/', options) {
        const safeReturnTo = sanitizeClientReturnToPath(returnTo, '/');
        const base = `/api/auth/login?return_to=${encodeURIComponent(safeReturnTo)}`;
        if (options?.prompt) {
            return `${base}&prompt=${encodeURIComponent(options.prompt)}`;
        }
        return base;
    }
    redirectTo(url) {
        if (typeof window !== 'undefined' && window.location) {
            window.location.assign(url);
        }
    }
    async updateProfile(patch) {
        this.sessionEpoch++;
        const response = await fetch('/api/user/profile', {
            method: 'PUT',
            credentials: 'same-origin',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
            body: JSON.stringify(patch),
        });
        if (!response.ok) {
            const errBody = (await response.json().catch(() => ({})));
            throw new Error(errBody.error || `Failed to save profile (${response.status})`);
        }
        const data = (await response.json());
        if (data?.user) {
            this.currentUser.set(data.user);
            writeCachedKitAuthSnapshot({
                user: data.user,
                accountHubUrl: this.accountHubUrl(),
                oidcIssuer: this.oidcIssuer(),
                oidcClientId: this.oidcClientId(),
                updatedAt: Date.now(),
            });
        }
        return data.user;
    }
    async logout() {
        this.sessionEpoch++;
        try {
            await fetch('/api/auth/logout?silent=1', {
                method: 'POST',
                credentials: 'same-origin',
                cache: 'no-store',
            });
        }
        catch {
            // Ignore network errors on logout
        }
        finally {
            notifyActiveThemeService({
                issuerUrl: null,
                authenticated: false,
            });
            clearCachedKitAuthSnapshot();
            this.currentUser.set(null);
            this.isDegraded.set(false);
            this.degradedMode.set(null);
            this.degradedSnapshotTimestamp.set(null);
        }
    }
    getLogoutRedirectUrl() {
        const issuer = this.oidcIssuer();
        if (issuer && typeof window !== 'undefined' && window.location?.origin) {
            return `${issuer.replace(/\/+$/, '')}/logout?post_logout_redirect_uri=${encodeURIComponent(window.location.origin + '/')}`;
        }
        return '/';
    }
    static { this.ɵfac = function KitAuthService_Factory(__ngFactoryType__) { return new (__ngFactoryType__ || KitAuthService)(); }; }
    static { this.ɵprov = /*@__PURE__*/ i0.ɵɵdefineInjectable({ token: KitAuthService, factory: KitAuthService.ɵfac, providedIn: 'root' }); }
}
(() => { (typeof ngDevMode === "undefined" || ngDevMode) && i0.ɵsetClassMetadata(KitAuthService, [{
        type: Injectable,
        args: [{
                providedIn: 'root',
            }]
    }], () => [], null); })();
