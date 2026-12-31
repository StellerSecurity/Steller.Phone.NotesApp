import { generateBackupCode, backupCode, runBackupCrypto } from './backup/backup-client';
import { validateBackupPayload } from './backup/backup-format';
import { sanitizeNoteContent } from '../app/add-note/rich-text-editor/editor-document';
import { ScreenshotProtectionService } from '../app/services/screenshot-protection.service';
import { LocalNote, copyTrashedNotes, restoreSourceIds, restorationCleanup, RestoreObservation } from './note-restoration';
import '@angular/compiler';
import { firstValueFrom, timeout } from 'rxjs';
import { HttpClient, HttpXhrBackend } from '@angular/common/http';
import { Storage } from '@ionic/storage';
import { openNotesDatabase } from './notes-database';
import { LocalAccountProfiles } from './local-account-profiles';
import { CryptoKeyService } from '../app/services/crypto-key.service';
import { CryptoService } from '../app/services/crypto.service';
import { SecureStorageService } from '../app/services/secure-storage.service';
import { NotesStorageService } from '../app/services/notes-storage.service';
import { NotesService } from '../app/services/notes.service';
import { BackgroundNotesSyncService } from '../app/services/background-notes-sync.service';
import { OutboxStorage } from '../app/services/outbox-storage.service';
import { NotesApiV1Service } from '../app/services/notes-api-v1.service';
import { SyncWorkerService } from '../app/services/sync-worker.service';
import { RealtimeNotesService } from '../app/services/realtime-notes.service';
import { IdentityAuthService } from '../app/services/identity-auth.service';
import { AuthService } from '../app/services/auth.service';
import { SecretapiService } from '../app/services/secretapi.service';
import { Secret } from '../app/models/Secret';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { App } from '@capacitor/app';
import { Share } from '@capacitor/share';
import { Preferences } from '@capacitor/preferences';
import { Haptics, NotificationType } from '@capacitor/haptics';
import { folderResolver } from '../app/utils/folder-reference';
import { homeNotePlainText } from '../app/utils/home-note-preview.util';
import { nextNoteVersion } from '../app/utils/note-version';
import { createVault, exportServerBundleFromHeader, extractPlainEAK, unpackCipherBlob } from '@stellarsecurity/stellar-crypto';
import { Injector, runInInjectionContext, ɵ_sanitizeHtml } from '@angular/core';
import type { NgZone } from '@angular/core';
import type { Folder } from '../app/models/Folder';
import type { NoteV1 } from '../app/models/NoteV1';
import type { OutboxOp } from '../app/models/Sync';

const appearance = registerPlugin<{
  appearance(options: { theme: string; overlay: string; language?: string }): Promise<void>;
  selectionFeedback(): Promise<{ performed: boolean }>;
  errorFeedback(): Promise<{ performed: boolean }>;
  successFeedback(): Promise<{ performed: boolean }>;
  resetLocalApp(): Promise<void>;
  saveEncryptedBackup(options: { json: string; language: string }): Promise<{ saved: boolean }>;
  saveImage(options: { dataUrl: string }): Promise<{ saved: boolean }>;
  biometricStatus(): Promise<{ available: boolean; enabled: boolean; status: number }>;
  setBiometricLock(options: { enabled: boolean }): Promise<{ available: boolean; enabled: boolean; cancelled: boolean; status: number }>;
}>('StellarSecurity');
export function nativeSelectionFeedback(): Promise<{ performed: boolean }> | null {
  return Capacitor.getPlatform() === 'android' ? appearance.selectionFeedback() : null;
}
export function nativeErrorFeedback(): Promise<unknown> | null {
  if (Capacitor.getPlatform() === 'android') return appearance.errorFeedback();
  return Capacitor.isNativePlatform() ? Haptics.notification({ type: NotificationType.Error }) : null;
}
export function nativeSuccessFeedback(): Promise<unknown> | null {
  if (Capacitor.getPlatform() === 'android') return appearance.successFeedback();
  return Capacitor.isNativePlatform() ? Haptics.notification({ type: NotificationType.Success }) : null;
}
export function nativeSaveImage(dataUrl: string): Promise<{ saved: boolean }> | null {
  return Capacitor.getPlatform() === 'android' ? appearance.saveImage({ dataUrl }) : null;
}
export function nativeShareLink(url: string): Promise<{ activityType?: string }> | null {
  return Capacitor.isNativePlatform() ? Share.share({ title: 'Stellar Secret', url }) : null;
}
export async function updateNativeAppearance(theme: 'light' | 'dark', overlay: 'none' | 'modal' | 'popover'): Promise<void> {
  if (Capacitor.isNativePlatform()) await appearance.appearance({ theme, overlay, language: document.documentElement.lang || 'en' });
}

export function sanitizeEditorHtml(html: string): string {
  return ɵ_sanitizeHtml(document, html).toString();
}

export function createBrowserHttpClient(): HttpClient {
  return runInInjectionContext(Injector.create({ providers: [] }), () =>
    new HttpClient(new HttpXhrBackend({ build: () => new XMLHttpRequest() })));
}

export async function createRuntime(onChange: (snapshot: any) => void, platform: { http?: HttpClient; storage?: Storage; secure?: SecureStorageService; background?: boolean; screenProtection?: Pick<ScreenshotProtectionService, 'isEnabled' | 'setEnabled' | 'applyCurrentSetting'>; appLifecycle?: Pick<typeof App, 'addListener'>; localExport?: (json: string) => Promise<unknown>; backupCrypto?: typeof runBackupCrypto } = {}) {
  const backupCryptography = platform.backupCrypto || runBackupCrypto;
  const backListener = Capacitor.getPlatform() === 'android' ? await App.addListener('backButton', () => {
    const handleBack = (window as Window & { stellarHandleBack?: () => boolean }).stellarHandleBack;
    if (!handleBack?.()) void App.minimizeApp();
  }) : undefined;
  const screenProtection = platform.screenProtection || new ScreenshotProtectionService();
  const screenshotToggle = !!platform.screenProtection || Capacitor.isNativePlatform();
  const initialScreenProtection = screenshotToggle
    ? screenProtection.applyCurrentSetting().then(() => screenProtection.isEnabled()) : Promise.resolve(false);
  const http = platform.http || createBrowserHttpClient();
  const disk = platform.storage || await openNotesDatabase();
  let initialPreferences: Promise<any[]> | null = Promise.all([disk.get('notes.design.preferences.v1'), disk.get('ssAppearanceMode')]);
  const initialBiometricStatus = biometricStatus().catch(() => ({ available: false, enabled: false, status: -1 }));
  const secure = platform.secure || new SecureStorageService();
  const background = new BackgroundNotesSyncService();
  const profiles = new LocalAccountProfiles(disk, secure, () => background.clearQueueForAccountSwitch());
  await profiles.recover();
  const local = new NotesStorageService(disk);
  await local.init();
  // Recover only the guest profile. Never import old guest data into a signed-in
  // account or one whose keys/session still need account-profile recovery.
  const accountState = await Promise.all(['ssToken', 'ssUser', 'ssIdentitySession', 'ssAuthVersion', 'ssEakB64', 'ssEakB64_Encrypted']
    .map(key => secure.getItem(key)));
  const recoveredLegacy = accountState.every(value => value == null) && await local.recoverLegacyIntoEmptyStore();
  const keys = new CryptoKeyService();
  const legacyCrypto = new CryptoService();
  const secrets = new SecretapiService(http);
  const state = new NotesService(local);
  const outbox = new OutboxStorage(disk, background);
  const api = new NotesApiV1Service(http, secure, keys, outbox, background, state);
  const identity = new IdentityAuthService(http, secure, keys);
  // Isolated runtimes with an injected store must not rotate the device store.
  identity.useNativeRenewal = !platform.secure;
  const auth = new AuthService(http, secure, identity);
  const worker = new SyncWorkerService(http, outbox, { run: (fn: () => unknown) => fn() } as NgZone, secure, state);
  const realtime = new RealtimeNotesService(http, auth, secure);
  const notePasswords = new Map<string, string>();
  let records: LocalNote[] = [];
  let conflicts: string[] = [];
  let folderRecords: Folder[] = [];
  let backupPreview: { token: string; data: any; generation: number; expires: number } | null = null;
  let backupContextVersion = 0;
  let backupPreviewTimer: ReturnType<typeof setTimeout>;
  const clearBackupPreview = () => { backupContextVersion++; backupPreview = null; clearTimeout(backupPreviewTimer); };
  let user: any = null;
  let syncing = false;
  let failure = '';
  let serial: Promise<unknown> = Promise.resolve();
  let syncTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let exportingLocalNotes = false;
  const pendingDeletes = new Set<string>();
  const dirtyViews = new Set<string>();
  const acknowledgedVersions = new Map<string, number>();
  let editingId: string | null = null;
  let reauthenticationRequired = false;
  let signingOut = false;

  const readArray = (raw: string): any[] => {
    const parsed = JSON.parse(raw || '[]');
    if (!Array.isArray(parsed)) throw new Error('notesStorageInvalid');
    return parsed;
  };
  const plainText = homeNotePlainText;
  // Status changes do not change note text. Keep previews with the note object
  // so repeated snapshots avoid parsing the whole library again. Protected
  // notes are deliberately excluded: decrypted previews must not outlive a lock.
  const previews = new WeakMap<LocalNote, { html: string; body: string }>();
  const previewText = (note: LocalNote, html: string) => {
    if (note.protected) return plainText(html);
    const cached = previews.get(note);
    if (cached?.html === html) return cached.body;
    const body = plainText(html);
    previews.set(note, { html, body });
    return body;
  };
  const stored = () => {
    const raw = state.getNotes();
    return state.appHasPasswordChallenge() ? legacyCrypto.decrypt(raw, state.getNotesAppPassword()) : raw;
  };
  if (!state.appHasPasswordChallenge()) {
    records = readArray(stored());
    folderRecords = readArray(state.getFolders());
  }
  const snapshot = () => {
    const hidden = restoreSourceIds(records);
    return ({
    notes: records.filter(note => !hidden.has(note.id)).map(note => {
      let title = note.title || '', html = note.text || '';
      if (note.protected) {
        const password = notePasswords.get(note.id);
        if (password) {
          title = legacyCrypto.decrypt(title, password);
          html = legacyCrypto.decrypt(html, password);
        } else { title = ''; html = ''; }
      }
      return { id: note.id, title, html, body: previewText(note, html), folder: note.folder || '',
        pin: !!note.pinned, star: !!note.favorite, locked: !!note.protected, unlocked: notePasswords.has(note.id),
        deleted: !!note.deleted, deletedAt: note.deleted_at, baseVersion: Number(note.base_version || 0), acknowledgedVersion: acknowledgedVersions.get(note.id), modifiedAt: new Date(Number.isFinite(Number(note.last_modified)) && Number(note.last_modified) > 0 && Number(note.last_modified) < 8640000000000000 ? Number(note.last_modified) : Date.now()).toISOString() };
    }),
    folders: folderRecords.filter(folder => !folder.deleted && folder.name.trim()).map(folder => folder.name),
    user: auth.isLoggedIn && user ? { email: user.email, authVersion: user.auth_version } : null,
    loggedIn: auth.isLoggedIn, syncing,
    reauthenticationRequired: !!user && (reauthenticationRequired || auth.reauthenticationRequired),
    accountEmail: user?.email || null,
    failure: failure || (auth.isLoggedIn && (!navigator.onLine || !auth.hasActiveSession || state.hasPendingMutations()) ? 'syncPending' : ''), conflicts: [...conflicts],
    appLocked: state.appHasPasswordChallenge() && !state.getNotesAppPassword(),
    appLockEnabled: state.appHasPasswordChallenge(),
  });
  };
  const emit = () => { if (!disposed) onChange(snapshot()); };
  const persist = async () => {
    // When locked, the empty in-memory view must never replace encrypted data.
    if (state.shouldAskForPassword()) throw new Error('notesLocked');
    if (local.hasStorageError$.value) await local.retryFailedWrites();
    const noteJson = JSON.stringify(records), folderJson = JSON.stringify(folderRecords);
    const locked = state.appHasPasswordChallenge();
    const password = state.getNotesAppPassword();
    // A download with no collection changes must not rewrite the local store
    // or its compatibility mirror (which can still hold a recovery source).
    if (locked || state.getNotes() !== noteJson) state.setNotes(locked ? legacyCrypto.encrypt(noteJson, password) : noteJson);
    if (locked || state.getFolders() !== folderJson) state.setFolders(locked ? legacyCrypto.encrypt(folderJson, password) : folderJson);
    state.setDecryptedNotes(noteJson);
    await state.flushPersistence();
  };
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const result = serial.then(work);
    serial = result.catch(() => undefined);
    return result;
  };
  const queueSync = () => {
    if (activeSync) { refreshPending = true; return; }
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { void sync().catch(() => undefined); }, 250);
  };
  async function wipeLocal() {
    auth.clearAuthenticationState();
    await outbox.clear();
    await disk.remove('notes.design.pending-deletes.v1'); await disk.remove('notes.design.folders-pending.v1');
    keys.clearRuntimeKeys(); notePasswords.clear(); pendingDeletes.clear();
    for (const key of ['ssToken','ssUser','ssEakB64','ssEakB64_Encrypted']) await secure.removeItem(key);
    await identity.clearSession();
    records = []; folderRecords = []; user = null;
    state.clearSensitiveRuntimeState();
    state.setAppPasswordChallengeEnabled(false);
    state.clearAppUnlockFailures();
    await persist();
  }
  const uploadNotes = (notes: LocalNote[]) => notes.map(({ sync_pending, restore_sources, conflict_origin, ...note }) => note);
  async function reconcileNativeUploads() {
    const queued = await outbox.getAll();
    const confirmed = outbox.takeNativeUploads();
    if (confirmed.size) {
      for (const note of records) {
        const version = confirmed.get(note.id);
        const pending = state.getPendingMutation(note.id);
        if (!version || version !== Number(note.last_modified) || pending?.type === 'delete'
          || (pending && pending.localUpdatedAt !== version)) continue;
        note.base_version = version;
        note.sync_pending = false;
        acknowledgedVersions.set(note.id, version);
        state.clearPendingMutation(note.id);
      }
    }
    return queued;
  }
  async function queueUnsaved() {
    if (state.shouldAskForPassword() || disposed) throw new Error('notesLocked');
    const queued = await reconcileNativeUploads();
    // An expired session still owns its local edits. Older builds saved new
    // notes with base_version=0 but no pending flag while authentication expired.
    const updates = records.filter(note => (note.sync_pending || (!!user && !note.deleted && note.base_version === 0))
      && !queued.some(op => op.payload.notes?.some(item => item.id === note.id && Number(item.last_modified) === Number(note.last_modified))));
    if (updates.length || await disk.get('notes.design.folders-pending.v1')) {
      await api.upload(0, uploadNotes(updates), undefined, folderRecords, true);
      await disk.remove('notes.design.folders-pending.v1');
    }
    const deletes = [...pendingDeletes].filter(id => !queued.some(op => op.payload.deleted_ids?.includes(id)));
    if (deletes.length) await api.deleteNotes(deletes);
    for (const note of records) note.sync_pending = false;
    await persist();
  }
  let signingIn = false;
  let activeSync: Promise<void> | undefined;
  let activeLocalSync = false;
  let refreshPending = false;
  function sync(): Promise<void> {
    // A caller reconnecting during an offline inbox merge must await a real
    // online pass, rather than receiving the older local-only promise.
    if (activeSync && activeLocalSync && navigator.onLine) return activeSync.then(() => sync());
    if (!activeSync) clearTimeout(syncTimer);
    if (!activeSync) activeSync = performSync().finally(() => {
      activeSync = undefined;
      if (refreshPending) {
        refreshPending = false;
        if (!disposed && auth.isLoggedIn) queueSync();
      }
    });
    return activeSync;
  }
  async function performSync(): Promise<void> {
    if (exportingLocalNotes || signingIn || signingOut || syncing || (!auth.isLoggedIn && !user) || disposed
      || (state.appHasPasswordChallenge() && !state.getNotesAppPassword())) return;
    syncing = true; failure = ''; emit();
    try {
      let localOnly = !navigator.onLine;
      activeLocalSync = localOnly;
      if (!localOnly) {
        await auth.initializeAuthState();
        if (!auth.hasActiveSession) { failure = auth.reauthenticationRequired ? 'reauthenticationRequired' : 'syncPending'; localOnly = true; activeLocalSync = true; }
      }
      await serial;
      const token = await secure.getItem('ssToken'), generation = outbox.generation;
      const currentSession = async () => token === await secure.getItem('ssToken') && generation === outbox.generation
        && !disposed && auth.isLoggedIn && !state.shouldAskForPassword();
      if (state.shouldAskForPassword() || disposed) return;
      if (!localOnly) {
        await exclusive(queueUnsaved);
        await worker.trySync();
        const queuedDeletes = new Set<string>();
        for (const op of await outbox.getAll()) for (const id of op.payload.deleted_ids || []) queuedDeletes.add(id);
        for (const id of pendingDeletes) if (!queuedDeletes.has(id)) { pendingDeletes.delete(id); state.clearPendingMutation(id); }
        await disk.set('notes.design.pending-deletes.v1', [...pendingDeletes]);
      }
      await exclusive(async () => {
        if (await currentSession()) await reconcileNativeUploads();
      });
      if (!await currentSession()) return;
      const known: Record<string, number> = {};
      const hiddenRestoreSources = restoreSourceIds(records);
      const foldersById = new Map(folderRecords.map(folder => [folder.id, folder]));
      for (const note of records) if (!state.hasAnyPendingMutation(note.id) && !note.restore_sources?.length && !hiddenRestoreSources.has(note.id)) {
        const folder = note.folder_id ? foldersById.get(note.folder_id) : null;
        const unresolvedFolder = note.folder_id && (!folder || folder.deleted);
        if (!unresolvedFolder && Number(note.base_version) === Number(note.last_modified)) known[note.id] = Number(note.last_modified);
      }
      const incoming = await api.download(0, 1000, known, localOnly);
      // The receipt covers the entire batch. Keep it for another offline pass
      // if an open editor or queued change prevented applying a remote edit.
      let deferred = false, unreadable = false;
      if (!await currentSession()) return;
      await exclusive(async () => {
        if (!await currentSession()) { deferred = true; return; }
        const hiddenRestoreSources = restoreSourceIds(records);
        const merged = new Map(records.map(note => [note.id, note]));
        const restorationChecks = new Map<string, RestoreObservation>();
        for (const encrypted of incoming.notes) {
          const localNote = merged.get(encrypted.id);
          if (encrypted.deleted && !encrypted.text) {
            const removalVersion = Number(encrypted.last_modified);
            if (!Number.isSafeInteger(removalVersion) || removalVersion <= 0
              || (localNote && Number(localNote.last_modified) > removalVersion)) continue;
            restorationChecks.set(encrypted.id, { version: Number(encrypted.last_modified), deleted: true, matches: false, stub: true });
            if (hiddenRestoreSources.has(encrypted.id)) continue;
            if (!state.hasAnyPendingMutation(encrypted.id) && !dirtyViews.has(encrypted.id) && editingId !== encrypted.id) {
              merged.delete(encrypted.id);
            } else deferred = true;
            continue;
          }
          const restoring = !!localNote?.restore_sources?.length || hiddenRestoreSources.has(encrypted.id);
          if (state.getPendingMutation(encrypted.id) && !restoring) { deferred = true; continue; }
          let text: string, title: string;
          try {
            text = await keys.decryptText(unpackCipherBlob(encrypted.text), encrypted.id);
            title = encrypted.title ? await keys.decryptText(unpackCipherBlob(encrypted.title), encrypted.id + '#title') : '';
          } catch {
            // Keep the last readable copy. Let unrelated notes through, but never
            // acknowledge the batch or retire restore sources on a partial read.
            unreadable = true;
            continue;
          }
          const sameContent = localNote && JSON.stringify([localNote.title,localNote.text,localNote.folder_id,!!localNote.protected,!!localNote.favorite,!!localNote.pinned]) === JSON.stringify([title,text,encrypted.folder_id,!!encrypted.protected,!!encrypted.favorite,!!encrypted.pinned]);
          if (restoring) restorationChecks.set(encrypted.id, { version: Number(encrypted.last_modified), deleted: !!encrypted.deleted, stub: false,
            matches: !!localNote && (localNote.title || '') === title && localNote.text === text
              && ['protected', 'favorite', 'pinned', 'deleted', 'auto_wipe'].every(flag => !!(localNote as any)[flag] === !!(encrypted as any)[flag])
              && (hiddenRestoreSources.has(encrypted.id) || (localNote.folder_id ?? null) === (encrypted.folder_id ?? null)) });
          if (state.getPendingMutation(encrypted.id)) { deferred = true; continue; }
          if (sameContent && Number(encrypted.last_modified) === Number(localNote.last_modified)) {
            localNote.base_version = Number(encrypted.last_modified);
            acknowledgedVersions.set(encrypted.id, Number(encrypted.last_modified));
          }
          if (localNote && Number(localNote.last_modified) > Number(encrypted.last_modified)) continue;
          if (editingId === encrypted.id || dirtyViews.has(encrypted.id)) {
            if (!sameContent || Number(localNote?.last_modified) !== Number(encrypted.last_modified)) deferred = true;
            continue;
          }
          merged.set(encrypted.id, { ...encrypted, text, title, restore_sources: localNote?.restore_sources, conflict_origin: localNote?.conflict_origin, deleted_at: encrypted.deleted ? Number(encrypted.deleted_at || encrypted.last_modified) : undefined });
        }
        if (!await currentSession()) return;
        const cleanup = restorationCleanup([...merged.values()], unreadable ? new Map() : restorationChecks);
        const retiring: Record<string, number> = {};
        for (const note of merged.values()) for (const source of note.restore_sources || []) if (cleanup.completed.has(source.id)) {
          retiring[source.id] = Math.max(retiring[source.id] || 0, source.version);
        }
        for (const id of cleanup.completed) { merged.delete(id); notePasswords.delete(id); state.clearPendingMutation(id); }
        for (const note of merged.values()) if (note.restore_sources) {
          note.restore_sources = note.restore_sources.filter(source => !cleanup.completed.has(source.id));
          if (!note.restore_sources.length) delete note.restore_sources;
        }
        for (const [id, version] of cleanup.retire) retiring[id] = version;
        records = [...merged.values()];
        const localFolders = new Map(folderRecords.map(folder => [folder.id, folder]));
        for (const folder of incoming.folders) {
          const previous = localFolders.get(folder.id);
          if (!previous || Number(folder.last_modified) >= Number(previous.last_modified)) localFolders.set(folder.id, folder);
        }
        folderRecords = [...localFolders.values()];
        const resolveFolder = folderResolver(folderRecords);
        for (const note of records) {
          if (!note.folder_id || state.hasAnyPendingMutation(note.id) || dirtyViews.has(note.id)) continue;
          const folder = localFolders.get(note.folder_id);
          if (folder && (!folder.deleted || note.folder)) {
            const reference = resolveFolder(note.folder_id, note.folder);
            note.folder_id = reference.folder_id; note.folder = reference.folder;
          }
        }
        await persist();
        if (Object.keys(retiring).length) {
          await outbox.discardChosenVersions(retiring);
          const queued = await outbox.getAll();
          for (const [id, version] of cleanup.retire) {
            // A later source edit must conflict instead of losing its content.
            const retirementVersion = version + 1;
            if (queued.some(op => op.payload.notes.some(note => note.id === id && note.deleted
              && note.text === '' && Number(note.last_modified) === retirementVersion))) continue;
            const opId = crypto.randomUUID();
            await outbox.enqueue({ opId, type: 'upload', attempt: 0, nextAt: Date.now(), createdAt: Date.now(),
              payload: { op_id: opId, since: 0, notes: [{ id, text: '', title: '', deleted: true,
                base_version: version, last_modified: retirementVersion, edit_session: crypto.randomUUID() }] } });
            state.markPendingMutation(id, 'update', retirementVersion);
          }
          queueSync();
        }
      });
      if (!await currentSession()) return;
      if (unreadable) throw new Error('syncFailed');
      if (!deferred) await api.acknowledgeDownload(incoming);
      if (incoming.foregroundStatus === 'success') reauthenticationRequired = false;
      else if (!localOnly) {
        if (incoming.foregroundStatus === 'unauthorized') reauthenticationRequired = true;
        failure = reauthenticationRequired ? 'reauthenticationRequired' : 'syncPending';
      }
      const remaining = await outbox.getAll();
      conflicts = [...new Set(remaining.filter(op => op.conflict).reduce<string[]>((ids, op) => ids.concat((op.payload.notes || []).map(note => note.id)), []))];
      if (remaining.length) failure = conflicts.length ? 'syncConflict' : 'syncPending';
    } catch (error: any) {
      if (error?.status === 401) reauthenticationRequired = true;
      failure = reauthenticationRequired ? 'reauthenticationRequired' : 'syncFailed';
      throw error;
    }
    finally { syncing = false; emit(); }
  }
  await auth.initializeAuthState({ refresh: false });
  const wipeDays = state.getAppWipeAfterDays(), lastUnlock = state.getLastSuccessfulAppUnlockAt();
  if (state.appHasPasswordChallenge() && wipeDays > 0 && lastUnlock > 0 && Date.now() - lastUnlock >= wipeDays * 86400000) {
    if (recoveredLegacy) throw new Error('notesStorageRecoveryExpired');
    await wipeLocal();
  }
  for (const op of await outbox.getAll()) {
    for (const note of op.payload.notes || []) state.markPendingMutation(note.id, 'update', Number(note.last_modified));
    for (const id of op.payload.deleted_ids || []) { state.markPendingMutation(id, 'delete'); pendingDeletes.add(id); }
  }
  for (const id of await disk.get('notes.design.pending-deletes.v1') || []) pendingDeletes.add(id);
  for (const note of records) if (note.sync_pending) state.markPendingMutation(note.id, 'update', Number(note.last_modified));
  const activeRoot = await secure.getItem('ssEakB64');
  if (activeRoot && !snapshot().appLocked) await keys.importEAK(activeRoot);
  else auth.clearAuthenticationState();
  const cachedUser = await secure.getItem('ssUser');
  if (cachedUser) user = JSON.parse(cachedUser);
  const refresh = () => { if (syncing) refreshPending = true; else queueSync(); };
  window.addEventListener('stellar:notes-changed', refresh);
  window.addEventListener('online', refresh);
  const showOfflineState = () => emit();
  window.addEventListener('offline', showOfflineState);
  // Resume events from the native app and the browser describe the same
  // transition. Fetch once immediately, keeping cached notes on screen.
  let foreground = !document.hidden;
  const foregroundChanged = (active: boolean) => {
    if (disposed) return;
    const resumed = active && !foreground;
    foreground = active;
    if (!resumed) return;
    if (activeSync) refreshPending = true;
    else void sync().catch(() => undefined);
  };
  const visibilityChanged = () => foregroundChanged(!document.hidden);
  document.addEventListener('visibilitychange', visibilityChanged);
  const appStateListener = (Capacitor.isNativePlatform() || platform.appLifecycle)
    ? await (platform.appLifecycle || App).addListener('appStateChange', state => foregroundChanged(state.isActive)) : undefined;
  const poll = setInterval(() => { if (foreground && !document.hidden) refresh(); }, 30000);
  if (platform.background !== false) realtime.init();
  // Keep the 30-second fallback and realtime hints for incoming changes. The
  // faster timer handles unfinished work and remains the fallback whenever the
  // realtime connection is unavailable, preserving the existing retry latency.
  // Native background work remains responsible while the app is not visible;
  // returning to the app always triggers an immediate sync above.
  const retryTimer = platform.background !== false ? setInterval(() => {
    if (!foreground || document.hidden || !navigator.onLine || !auth.isLoggedIn || syncing
      || (state.appHasPasswordChallenge() && !state.getNotesAppPassword())) return;
    if (!realtime.isConnected || failure === 'syncPending' || failure === 'syncFailed' || pendingDeletes.size
      || state.hasPendingMutations() || records.some(note => note.sync_pending)) void sync().catch(() => undefined);
  }, 10000) : undefined;

  async function accountProfile() {
    return { notes: records, folders: folderRecords, outbox: await outbox.getAll(),
      pendingDeletes: [...pendingDeletes], foldersPending: !!await disk.get('notes.design.folders-pending.v1') };
  }
  async function saveAccountProfile(owner: any) {
    if (!owner) return;
    await profiles.save(owner.id, await accountProfile());
  }
  async function selectAccountProfile(owner: any, next: any): Promise<{ selected: boolean; operations: OutboxOp[] }> {
    if (owner && String(owner.id) === String(next.id)) return { selected: false, operations: [] };
    const saved = await profiles.load(next.id);
    if (!owner && !saved) return { selected: false, operations: [] };
    const previousIds = new Set([...records.map(note => note.id), ...pendingDeletes]);
    await background.clearQueueForAccountSwitch();
    await outbox.clear();
    previousIds.forEach(id => state.clearPendingMutation(id));
    const guestNotes = !owner ? records : [], guestFolders = !owner ? folderRecords : [];
    records = [...(saved?.notes || []), ...guestNotes.filter(note => !saved?.notes.some(other => other.id === note.id))];
    folderRecords = [...(saved?.folders || []), ...guestFolders.filter(folder => !saved?.folders.some(other => other.id === folder.id))];
    pendingDeletes.clear(); saved?.pendingDeletes.forEach(id => pendingDeletes.add(id));
    dirtyViews.clear(); acknowledgedVersions.clear(); notePasswords.clear(); editingId = null;
    for (const note of records) if (note.sync_pending) state.markPendingMutation(note.id, 'update', Number(note.last_modified));
    for (const op of saved?.outbox || []) {
      for (const note of op.payload.notes || []) state.markPendingMutation(note.id, 'update', Number(note.last_modified));
      for (const id of op.payload.deleted_ids || []) state.markPendingMutation(id, 'delete');
    }
    await disk.set('notes.design.pending-deletes.v1', [...pendingDeletes]);
    if (saved?.foldersPending) await disk.set('notes.design.folders-pending.v1', true);
    else await disk.remove('notes.design.folders-pending.v1');
    return { selected: true, operations: saved?.outbox || [] };
  }
  async function acceptSession(result: any, password: string, showNewRecoveryCode = false) {
    clearBackupPreview();
    if (result.response?.response_code !== 200) throw new Error('loginFailed');
    const response = result.response;
    const previousOwner = user || JSON.parse(await secure.getItem('ssUser') || 'null');
    const root: Uint8Array | null = result.identity?.rootKey || null;
    let transitioning = false;
    try {
      const changingAccount = !!previousOwner && String(previousOwner.id) !== String(response.user.id);
      const returningAccount = !previousOwner && !!await profiles.load(response.user.id);
      if (changingAccount || returningAccount) {
        await profiles.begin(previousOwner?.id || 'guest', await accountProfile());
        transitioning = true;
      }
      auth.clearAuthenticationState();
      const selectedProfile = await selectAccountProfile(previousOwner, response.user);
      if (result.identity) await auth.prepareProtectedSession(result.identity);
      else {
        await auth.rememberLegacySession();
        await secure.setItem('ssToken', response.token);
      }
      if (!root && response.user.eak_b64 == null) {
        const { header } = await createVault(password);
        const bundle = exportServerBundleFromHeader(header);
        await auth.updateEak(bundle);
        Object.assign(response.user, { crypto_version: bundle.crypto_version, kdf_params: bundle.kdf_params, kdf_salt_b64: bundle.kdf_salt, eak_b64: bundle.eak });
      }
      const eak = root ? btoa(String.fromCharCode(...root)) : (await extractPlainEAK(password, {
        crypto_version: response.user.crypto_version, kdf_params: response.user.kdf_params,
        kdf_salt: response.user.kdf_salt_b64, eak: response.user.eak_b64,
      })).eakB64;
      await keys.importEAK(eak);
      user = response.user;
      await secure.setItem('ssUser', JSON.stringify(user));
      if (state.appHasPasswordChallenge()) await secure.setItem('ssEakB64_Encrypted', legacyCrypto.encrypt(eak, state.getNotesAppPassword()));
      else await secure.setItem('ssEakB64', eak);
      await secure.setItem('ssToken', response.token);
      for (const op of selectedProfile.operations) await outbox.enqueue(op);
      await auth.initializeAuthState();
      await persist();
      if (transitioning) { await profiles.commit(); transitioning = false; }
      reauthenticationRequired = false;
      const guest = !previousOwner && !selectedProfile.selected ? records.filter(note => !note.deleted) : [];
      if (guest.length || (!previousOwner && !selectedProfile.selected && folderRecords.length)) await api.upload(0, uploadNotes(guest), undefined, folderRecords, true);
      // Sign-in releases its guard before starting the initial download.
      if (!signingIn) void sync().catch(() => undefined);
      const recoveryCode = showNewRecoveryCode ? identity.pendingRecoveryCode : null;
      identity.clearRecoveryCode();
      return { recoveryCode };
    } catch (error) {
      if (transitioning) {
        runtime.dispose();
        await profiles.recover();
        throw new Error('localAccountReloadRequired');
      }
      throw error;
    } finally { root?.fill(0); }
  }

  function biometricStatus() { return Capacitor.isNativePlatform()
    ? appearance.biometricStatus()
    : Promise.resolve({ available: false, enabled: false, status: -1 }); }
  let biometric = await initialBiometricStatus;
  const capabilities = { native: Capacitor.isNativePlatform(), biometric: biometric.available || biometric.enabled, screenshotToggle, localExport: Capacitor.getPlatform() === 'android' || !!platform.localExport };
  let screenshotEnabled = await initialScreenProtection;
  const runtime = {
    snapshot,
    sync,
    async resolveConflicts() {
      let step: 'queueRead' | 'remoteRead' | 'localDraft' | 'remoteDecrypt' | 'queuedDecrypt' | 'localWrite' | 'queueWrite' = 'queueRead';
      try { await exclusive(async () => {
        const queued = await outbox.getAll();
        const ops = queued.filter(op => op.conflict);
        const versions: Record<string, number> = {};
        for (const op of ops) for (const note of op.payload.notes || []) versions[note.id] = Math.max(versions[note.id] || 0, Number(note.last_modified));
        if (!Object.keys(versions).length) return;
        const generation = outbox.generation;
        step = 'remoteRead';
        const incoming = await api.download(0);
        // A prefetched delta is not a complete account view. Never retire
        // conflict drafts based on a failed or offline foreground read.
        if (incoming.foregroundStatus !== 'success') throw new Error('conflictRemoteReadFailed');
        if (disposed || generation !== outbox.generation || !auth.isLoggedIn) throw new Error('Note session changed');
        const plannedCopies: LocalNote[] = [];
        const plannedPasswords = new Map<string, string>();
        const content = (note: LocalNote) => JSON.stringify([note.title || '', note.text,
          note.folder_id ?? null, note.folder || '', !!note.protected, !!note.favorite,
          !!note.pinned, !!note.deleted, !!note.auto_wipe, note.deleted_at ?? null]);
        for (const id of Object.keys(versions)) {
          step = 'localDraft';
          const local = records.find(note => note.id === id);
          let latestQueuedNote: NoteV1 | undefined;
          for (const op of queued) if (op.type === 'upload') for (const note of op.payload.notes) {
            if (note.id === id && (!latestQueuedNote || Number(note.last_modified) > Number(latestQueuedNote.last_modified))) latestQueuedNote = note;
          }
          if (!latestQueuedNote || !Number.isSafeInteger(Number(latestQueuedNote.last_modified))) throw new Error('conflictNoteMissing');
          const queuedVersion = Number(latestQueuedNote.last_modified);
          const localVersion = Number(local?.last_modified);
          if (local && !Number.isSafeInteger(localVersion)) throw new Error('conflictNoteChanged');
          // Older releases may leave a durable encrypted upload without the
          // matching visible record. Authenticate that saved draft before any
          // mutation instead of leaving the whole conflict selection blocked.
          const sources: LocalNote[] = [];
          if (!local || localVersion < queuedVersion) {
            step = 'queuedDecrypt';
            const recovered = await api.openQueuedDraft(latestQueuedNote);
            sources.push(recovered);
            // A different visible draft must survive as well. Never replace it
            // merely because the outbox has a higher version number.
            if (local && content(local) !== content(recovered)) sources.push(local);
          } else sources.push(local);
          versions[id] = Math.max(queuedVersion, local ? localVersion : 0);
          const encrypted = incoming?.notes.find(note => note.id === id);
          let server: LocalNote | undefined;
          if (encrypted && !(encrypted.deleted && !encrypted.text)) {
            step = 'remoteDecrypt';
            server = { ...encrypted,
              title: encrypted.title ? await keys.decryptText(unpackCipherBlob(encrypted.title), id + '#title') : '',
              text: await keys.decryptText(unpackCipherBlob(encrypted.text), id),
              deleted_at: encrypted.deleted ? Number(encrypted.deleted_at || encrypted.last_modified) : undefined };
            // Versions can differ even when both devices hold the exact same draft.
            // Compare all stored content and flags locally, without rewriting HTML.
          }
          for (const source of sources) {
            if (server && content(source) === content(server)) continue;
            step = 'localDraft';
            // The preserved copy and its origin are saved before changing the outbox.
            // Reuse it after an interrupted resolution, including across app restarts.
            let copy = [...records, ...plannedCopies].find(note => note.conflict_origin?.id === id
              && note.conflict_origin.version === Number(source.last_modified)
              && content(note) === content(source));
            if (!copy) {
              copy = { ...source, id: crypto.randomUUID(), base_version: 0,
                last_modified: nextNoteVersion([...records, ...plannedCopies]), sync_pending: true,
                conflict_origin: { id, version: Number(source.last_modified) } };
              plannedCopies.push(copy);
            }
            if (source === local && notePasswords.has(id)) plannedPasswords.set(copy.id, notePasswords.get(id)!);
          }
        }
        if (disposed || generation !== outbox.generation || !auth.isLoggedIn) throw new Error('Note session changed');
        // Validate the WHOLE selection before adding any draft to the live
        // collection. A later unreadable/missing/newer draft must not leave
        // an earlier copy visible or eligible for automatic upload on failure.
        records = [...records, ...plannedCopies];
        for (const copy of plannedCopies) state.markPendingMutation(copy.id, 'update', Number(copy.last_modified));
        for (const [id, password] of plannedPasswords) notePasswords.set(id, password);
        step = 'localWrite';
        await persist();
        if (disposed || generation !== outbox.generation || !auth.isLoggedIn) throw new Error('Note session changed');
        step = 'queueWrite';
        await outbox.discardChosenVersions(versions);
        records = records.filter(note => !(note.id in versions));
        for (const id of Object.keys(versions)) { state.clearPendingMutation(id); notePasswords.delete(id); dirtyViews.delete(id); }
        editingId = null; conflicts = [];
        step = 'localWrite';
        await persist(); await queueUnsaved();
      }); } catch (error: any) {
        // Production builds must explain the failed step without exposing note
        // contents, identifiers, encryption material or the original exception.
        if (['conflictNoteMissing', 'conflictNoteChanged', 'Note session changed',
          'identitySessionExpired', 'reauthenticationRequired'].includes(error?.message) || error?.status === 401) throw error;
        const failures = { queueRead: 'conflictQueueReadFailed', remoteRead: 'conflictRemoteReadFailed',
          localDraft: 'conflictDraftReadFailed', queuedDecrypt: 'conflictDraftReadFailed', remoteDecrypt: 'conflictRemoteDecryptFailed',
          localWrite: 'conflictLocalWriteFailed', queueWrite: 'conflictQueueWriteFailed' };
        throw new Error(failures[step]);
      }
      await sync(); emit();
    },
    setEditing(id: string | null) { editingId = id; },
    markDirty(id: string, dirty = true) { if (dirty) dirtyViews.add(id); else dirtyViews.delete(id); },
    capabilities,
    generateBackupCode,
    async inspectBackup(encrypted: string, code: string, signal?: AbortSignal) {
      clearBackupPreview();
      if (disposed || snapshot().appLocked || signingIn) throw new Error('notesLocked');
      const generation = outbox.generation, contextVersion = backupContextVersion;
      const json = await backupCryptography('decrypt', encrypted, backupCode(code), signal);
      const data = validateBackupPayload(JSON.parse(json));
      if (disposed || snapshot().appLocked || outbox.generation !== generation || backupContextVersion !== contextVersion) throw new Error('notesLocked');
      const token = crypto.randomUUID();
      backupPreview = {token, data, generation, expires: performance.now() + 120000};
      backupPreviewTimer = setTimeout(clearBackupPreview, 120000);
      return {token, notes: data.notes.length, folders: data.folders.length};
    },
    discardBackup() { clearBackupPreview(); },
    async importBackup(token: string) {
      await activeSync?.catch(() => undefined);
      return exclusive(async () => {
        const preview = backupPreview;
        if (!preview || preview.token !== token || preview.expires <= performance.now() || disposed || snapshot().appLocked || preview.generation !== outbox.generation) throw new Error('backupExpired');
        const previousNotes = records, previousFolders = folderRecords;
        const folders: Folder[] = [];
        const names = new Map(folderRecords.filter(f=>!f.deleted).map(f=>[f.name,f]));
        const mapping = new Map<string, Folder>();
        const importedByName = new Map<string, Folder | null>();
        for (const f of preview.data.folders) {
          let folder = !f.deleted && names.get(f.name);
          if (!folder) {
            folder = {id:crypto.randomUUID(),name:f.name,deleted:!!f.deleted || !f.name.trim(),last_modified:Date.now()};
            folders.push(folder);
            if (!folder.deleted) names.set(folder.name,folder);
          }
          mapping.set(f.id,folder);
          if (!folder.deleted) importedByName.set(f.name, importedByName.has(f.name) ? null : folder);
        }
        let version = nextNoteVersion(records);
        const notes: LocalNote[] = preview.data.notes.map((n: any) => {
          // Older exports can identify a folder only by name. Resolve within
          // this backup, never by guessing a similarly named device folder.
          const folder = n.folderId == null ? importedByName.get(n.folder) : mapping.get(n.folderId);
          return {id:crypto.randomUUID(),title:n.locked?n.encrypted.title:n.title,
            text:n.locked?n.encrypted.html:sanitizeNoteContent(n.html, sanitizeEditorHtml),
            protected:n.locked,pinned:n.pinned,favorite:n.favorite,deleted:n.deleted,
            deleted_at:n.deletedAt ?? undefined,folder_id:folder && !folder.deleted?folder.id:null,
            folder:folder && !folder.deleted?folder.name:'',last_modified:version++,base_version:0,sync_pending:!!user};
        });
        records = [...records,...notes]; folderRecords = [...folderRecords,...folders];
        try {
          for (const n of notes) state.markPendingMutation(n.id,'update',Number(n.last_modified));
          await persist();
          await disk.set('notes.design.folders-pending.v1',true);
        } catch (error) {
          records=previousNotes;folderRecords=previousFolders;
          for(const n of notes) state.clearPendingMutation(n.id);
          await persist().catch(() => undefined);
          throw error;
        }
        clearBackupPreview();emit();
        if (auth.hasActiveSession) queueSync();
        return {notes:notes.length,folders:folders.length};
      });
    },
    async saveEncryptedBackup(appPassword?: string, signal?: AbortSignal, encryptedCode?: string) {
      const checkCancelled = () => { if (signal?.aborted) throw new DOMException('Local export cancelled', 'AbortError'); };
      const ready = async <T>(work: Promise<T>): Promise<T> => {
        checkCancelled();
        if (!signal) return work;
        let cancelled: () => void = () => undefined;
        try {
          return await Promise.race([work, new Promise<never>((_resolve, reject) => {
            cancelled = () => reject(new DOMException('Local export cancelled', 'AbortError'));
            signal.addEventListener('abort', cancelled, { once: true });
          })]);
        } finally { signal.removeEventListener('abort', cancelled); }
      };
      checkCancelled();
      if (!capabilities.localExport) throw new Error('localExportUnavailable');
      if (exportingLocalNotes) throw new Error('localExportPending');
      if (signingIn || disposed) throw new Error('loginPending');
      if (snapshot().appLocked) throw new Error('notesLocked');
      const code = backupCode(encryptedCode!);
      const exportGeneration = outbox.generation;
      exportingLocalNotes = true;
      clearTimeout(syncTimer);
      try {
        if (activeSync) await ready(activeSync.catch(() => undefined));
        await ready(serial);
        await ready(state.flushPersistence());
        // Fresh app-code verification is required for every export, even while
        // Notes is already unlocked. Export failures never invoke a data wipe.
        if (state.appHasPasswordChallenge()) {
          const lock = await ready(disk.get('notes.local-export-auth.v1')) || { failed: 0, until: 0 };
          if (Number(lock.until) > Date.now()) throw Object.assign(new Error('localExportLockedOut'), { retryAfterMs: Number(lock.until) - Date.now() });
          let valid = false;
          try {
            if (typeof appPassword === 'string' && appPassword.length > 0) {
              const decoded = legacyCrypto.decrypt(state.getNotes(), appPassword);
              valid = !!decoded && Array.isArray(JSON.parse(decoded));
            }
          } catch { valid = false; }
          if (!valid) {
            const failed = Math.max(0, Math.min(20, Number(lock.failed) || 0)) + 1;
            const delay = failed < 5 ? 0 : Math.min(900000, 30000 * 2 ** Math.min(10, failed - 5));
            await disk.set('notes.local-export-auth.v1', { failed, until: delay ? Date.now() + delay : 0 });
            if (delay) throw Object.assign(new Error('localExportLockedOut'), { retryAfterMs: delay });
            throw new Error('wrongPassword');
          }
          await disk.remove('notes.local-export-auth.v1');
        }
        checkCancelled();
        if (disposed || snapshot().appLocked || outbox.generation !== exportGeneration) throw new Error('notesLocked');
        const payload = {
          format: 'stellar-notes-export', version: 1, exportedAt: new Date().toISOString(),
          notes: records.map(note => ({ id: note.id, folderId: note.folder_id ?? null,
            folder: note.folder || '', pinned: !!note.pinned, favorite: !!note.favorite,
            deleted: !!note.deleted, deletedAt: note.deleted_at ?? null, lastModified: Number(note.last_modified) || 0,
            ...(note.protected ? { locked: true, encrypted: { format: 'cryptojs-aes-passphrase',
              title: note.title || '', html: note.text || '' } }
              : { locked: false, title: note.title || '', html: note.text || '' }) })),
          folders: folderRecords.map(folder => ({ id: folder.id, name: folder.name,
            deleted: !!folder.deleted, lastModified: Number(folder.last_modified) || 0 }))
        };
        let json = JSON.stringify(payload, null, 2);
        {
          const encrypted = await backupCryptography('encrypt', json, code, signal);
          checkCancelled();
          if (disposed || snapshot().appLocked || outbox.generation !== exportGeneration) throw new Error('notesLocked');
          json = JSON.stringify({format:'stellar-encrypted-local-export',version:1,notesCount:payload.notes.length,
            foldersCount:payload.folders.length,lockedCount:payload.notes.filter(n=>n.locked).length,backup:JSON.parse(encrypted)});
        }
        return await (platform.localExport ? platform.localExport(json) : appearance.saveEncryptedBackup({ json, language: document.documentElement.lang || 'en' }));
      } finally {
        exportingLocalNotes = false;
        if (!disposed && auth.isLoggedIn) queueSync();
      }
    },
    async setScreenshotProtection(enabled: boolean) {
      if (!capabilities.screenshotToggle) throw new Error('screenProtectionUnavailable');
      await screenProtection.setEnabled(enabled);
      screenshotEnabled = await screenProtection.isEnabled();
      return { enabled: screenshotEnabled };
    },
    async setBiometricLock(enabled: boolean) {
      if (!Capacitor.isNativePlatform()) throw new Error('biometricUnavailable');
      const result = await appearance.setBiometricLock({ enabled });
      biometric = result;
      capabilities.biometric = result.available || result.enabled;
      return result;
    },
    async signIn(email: string, password: string, expectedAccountId?: string) {
      if (signingIn || signingOut) throw new Error('loginPending');
      signingIn = true;
      try {
        await activeSync?.catch(() => undefined);
        await serial;
        const result = await auth.signIn(email, password, true);
        if (expectedAccountId && String(result.response?.user?.id) !== expectedAccountId) {
          result.identity?.rootKey.fill(0);
          throw new Error('identityVerificationFailed');
        }
        return await acceptSession(result, password);
      } finally {
        signingIn = false;
        // Start fetching now, without the edit-debounce timer. Do not keep
        // the login screen waiting on a slow/offline download.
        if (auth.isLoggedIn) void sync().catch(() => undefined);
      }
    },
    async reauthenticate(email: string, password: string) {
      if (!user || user.email.trim().toLowerCase() !== email.trim().toLowerCase()) throw new Error('identityAccountSwitchRequiresLogout');
      return runtime.signIn(email, password, String(user.id));
    },
    async register(email: string, password: string) { if (password.length < 6) throw new Error('passwordTooShort'); return acceptSession(await auth.createProtectedAccount(email, password), password, true); },
    async recover(email: string, code: string, password: string) {
      if (password.length < 6) throw new Error('passwordTooShort');
      const session = await identity.recover(email, code, password);
      return acceptSession({ response: identity.sessionResponse(session), identity: session }, password);
    },
    async resetPassword(email: string, code: string, password: string) {
      const response = await firstValueFrom(auth.resetPassword({ email, confirmation_code: code, new_password: password }));
      if (response?.response_code !== 200) throw new Error('passwordResetFailed');
    },
    async forgot(email: string) {
      if (await auth.loginMethod(email) === 'opaque') return { recovery: true };
      const result = await firstValueFrom(auth.forgotPassword(email));
      if (result?.response_code !== 200) throw new Error('passwordResetFailed');
      return { recovery: false };
    },
    async restoreNotes(ids: string[]) {
      const restoredIds = await exclusive(async () => {
        if (snapshot().appLocked) throw new Error('notesLocked');
        let version = nextNoteVersion(records);
        const restored = copyTrashedNotes(records, ids, () => crypto.randomUUID(), () => version++);
        const resolveFolder = folderResolver(folderRecords);
        for (const copy of restored.copies) {
          const source = copy.restore_sources![copy.restore_sources!.length - 1].id;
          const reference = resolveFolder(copy.folder_id, copy.folder);
          copy.folder_id = reference.folder_id; copy.folder = reference.folder;
          if (notePasswords.has(source)) notePasswords.set(copy.id, notePasswords.get(source)!);
          state.markPendingMutation(copy.id, 'update', Number(copy.last_modified));
        }
        records = [...records, ...restored.copies];
        await persist();
        if (auth.hasActiveSession) { await queueUnsaved(); queueSync(); }
        return restored.restoredIds;
      });
      emit();
      return restoredIds;
    },
    async save(viewNotes: any[], viewFolders: string[], deletedIds: string[] = [], deletedFolderNames: string[] = [], changedIds?: string[]) {
      if (signingOut) throw new Error('logoutPending');
      return exclusive(async () => {
        if (snapshot().appLocked) throw new Error('notesLocked');
        viewFolders = viewFolders.filter(name => name.trim());
        const old = new Map(records.map(note => [note.id, note]));
        const names = new Set(viewFolders);
        if (JSON.stringify(viewFolders) !== JSON.stringify(folderRecords.filter(folder => !folder.deleted && folder.name.trim()).map(folder => folder.name)) || deletedFolderNames.length) await disk.set('notes.design.folders-pending.v1', true);
        for (const folder of folderRecords) if (!folder.deleted && deletedFolderNames.includes(folder.name)) { folder.deleted = true; folder.last_modified = Date.now(); }
        for (const name of viewFolders) if (!folderRecords.some(folder => !folder.deleted && folder.name === name)) folderRecords.push({ id: crypto.randomUUID(), name, last_modified: Date.now(), deleted: false });
        const viewIds = new Set(viewNotes.map(view => String(view.id)));
        const deleted = new Set(deletedIds);
        const next: LocalNote[] = records.filter(note => !viewIds.has(note.id) && !deleted.has(note.id));
        const changed = changedIds && new Set(changedIds);
        let version = nextNoteVersion(records);
        for (const view of viewNotes) {
          const id = String(view.id), previous = old.get(id);
          if (previous && changed && !changed.has(id)) { next.push(previous); continue; }
          const password = notePasswords.get(id);
          const folder = view.folder ? folderRecords.find(item => !item.deleted && item.name === view.folder) : undefined;
          let title = view.title || '', text = view.html ?? view.body ?? '';
          if (view.locked) {
            if (password) { title = legacyCrypto.encrypt(title, password); text = legacyCrypto.encrypt(text, password); }
            else if (previous?.protected) { title = previous.title || ''; text = previous.text; }
            else throw new Error('notePasswordRequired');
          }
          const note: LocalNote = { ...previous, id, base_version: Number(view.baseVersion ?? previous?.base_version ?? 0), title, text, folder: folder ? folder.name : view.folder || '', folder_id: folder?.id || null,
            protected: !!view.locked, favorite: !!view.star, pinned: !!view.pin, deleted: !!view.deleted, deleted_at: view.deletedAt ? new Date(view.deletedAt).getTime() : undefined };
          const comparable = (item: any) => JSON.stringify([item.title,item.text,item.folder,item.folder_id,!!item.protected,!!item.favorite,!!item.pinned,!!item.deleted]);
          if (!previous || comparable(previous) !== comparable(note)) {
            note.last_modified = version++;
            state.markPendingMutation(id, 'update', note.last_modified);
            note.sync_pending = !!user;
          }
          next.push(note);
        }
        folderRecords = [...viewFolders.map(name => folderRecords.find(folder => !folder.deleted && folder.name === name)!), ...folderRecords.filter(folder => !folder.deleted && !names.has(folder.name)), ...folderRecords.filter(folder => folder.deleted)];
        const removed = records.filter(note => deleted.has(note.id) && !viewIds.has(note.id));
        for (const note of removed) {
          if (auth.isLoggedIn) { pendingDeletes.add(note.id); state.markPendingMutation(note.id, 'delete'); }
          else state.clearPendingMutation(note.id);
        }
        await disk.set('notes.design.pending-deletes.v1', [...pendingDeletes]);
        records = next;
        await persist();
        for (const view of viewNotes) dirtyViews.delete(String(view.id));
        if (auth.hasActiveSession) {
          await queueUnsaved();
          queueSync();
        }
      });
    },
    async renameFolder(oldName: string, newName: string) {
      const folder = folderRecords.find(item => !item.deleted && item.name === oldName);
      if (folder) { await disk.set('notes.design.folders-pending.v1', true); folder.name = newName; folder.last_modified = Date.now(); }
    },
    async protectNote(id: string, password: string) {
      if (password.length < 6) throw new Error('passwordTooShort');
      notePasswords.set(String(id), password);
    },
    unlockNote(id: string, password: string) {
      const note = records.find(item => item.id === String(id));
      if (!note?.protected) throw new Error('noteNotFound');
      let text: string, title: string;
      try {
        text = legacyCrypto.decrypt(note.text, password);
        title = legacyCrypto.decrypt(note.title || '', password);
        if (!text && !title) throw new Error('wrongPassword');
      } catch { throw new Error('wrongPassword'); }
      notePasswords.set(String(id), password);
      return { text, title };
    },
    lockNote(id: string) { notePasswords.delete(String(id)); },
    async logout() {
      if (signingIn || signingOut) throw new Error('loginPending');
      signingOut = true;
      let transitioning = false;
      try {
        clearBackupPreview();
        await activeSync?.catch(() => undefined);
        await exclusive(async () => {
          if (snapshot().appLocked) throw new Error('notesLocked');
          if (!user) throw new Error('loginFailed');
          // Save the complete account profile before removing active access.
          // Unsent work stays here even when sync or remote revocation is down.
          await persist();
          await profiles.begin(user.id, await accountProfile()); transitioning = true;
          await background.clearQueueForAccountSwitch();
          await auth.revokeCurrentIdentity();
          auth.clearAuthenticationState();
          for (const key of ['ssToken','ssUser','ssEakB64','ssEakB64_Encrypted']) await secure.removeItem(key);
          await identity.clearSession();
          keys.clearRuntimeKeys(); notePasswords.clear(); user = null;
          for (const id of new Set([...records.map(note => note.id), ...pendingDeletes])) state.clearPendingMutation(id);
          records = []; folderRecords = []; reauthenticationRequired = false;
          await outbox.clear(); pendingDeletes.clear(); await disk.remove('notes.design.pending-deletes.v1'); await disk.remove('notes.design.folders-pending.v1'); await persist();
          await profiles.commit(); transitioning = false; emit();
        });
      } catch (error) {
        if (transitioning) { runtime.dispose(); await profiles.recover(); throw new Error('localAccountReloadRequired'); }
        throw error;
      } finally { signingOut = false; }
    },
    async resetLocalApp() {
      if (Capacitor.getPlatform() === 'android') {
        await appearance.resetLocalApp();
        return;
      }
      this.dispose();
      await activeSync?.catch(() => undefined);
      await serial;
      await wipeLocal();
      await background.clearDownloaded();
      await secure.clear();
      await state.flushPersistence();
      await disk.clear();
      // Keep old preview data from being imported again after the reset.
      await disk.set('notes.design.database-import.v1', { version: 1, state: 'complete' });
      await disk.set('storage_migration_version', '1');
      localStorage.clear();
      await Preferences.clear();
    },
    async setAppLock(password: string | null) {
      return exclusive(async () => {
        if (disposed || state.shouldAskForPassword()) throw new Error('notesLocked');
        if (password !== null && password.length < 6) throw new Error('passwordTooShort');
        const protectedBefore = state.appHasPasswordChallenge();
        if (!protectedBefore && password === null) return;
        const wrapped = protectedBefore ? await secure.getItem('ssEakB64_Encrypted') : null;
        const root = wrapped ? legacyCrypto.decrypt(wrapped, state.getNotesAppPassword()) : await secure.getItem('ssEakB64');
        if (password !== null) {
          if (root) await secure.setItem('ssEakB64_Encrypted', legacyCrypto.encrypt(root, password));
          state.setNotesAppPassword(password);
          state.setAppPasswordChallengeEnabled(true);
        } else {
          if (root) await secure.setItem('ssEakB64', root);
          state.setAppPasswordChallengeEnabled(false);
          state.setNotesAppPassword('');
        }
        state.recordSuccessfulAppUnlock();
        await persist();
        if (root) await secure.removeItem(password === null ? 'ssEakB64_Encrypted' : 'ssEakB64');
        emit();
      });
    },
    async lockApp() {
      clearBackupPreview();
      return exclusive(async () => {
        if (disposed || !state.appHasPasswordChallenge() || state.shouldAskForPassword()) return;
        await persist();
        state.setNotesAppPassword(''); state.setDecryptedNotes(null);
        keys.clearRuntimeKeys(); notePasswords.clear(); records = []; folderRecords = [];
        auth.clearAuthenticationState(); emit();
      });
    },
    async unlockApp(password: string) {
      return exclusive(async () => {
        if (disposed || !state.shouldAskForPassword()) return;
        let decoded: string;
        try {
          decoded = legacyCrypto.decrypt(state.getNotes(), password);
          if (!decoded) throw new Error('wrongPassword');
        } catch {
          const attempts = state.getFailedPasswordAppAttempts() + 1;
          state.setFailedPasswordAppAttempts(attempts);
          await state.flushPersistence();
          if (attempts >= 20) await wipeLocal();
          throw new Error('wrongPassword');
        }
        let parsed: LocalNote[], parsedFolders: Folder[];
        // A failure opening folders or the account key after reading the notes
        // is not a bad password. Leave the app locked and preserve all data.
        try {
          parsed = readArray(decoded);
          const folders = state.getFolders();
          parsedFolders = folders === '[]' ? [] : readArray(legacyCrypto.decrypt(folders, password));
          const wrapped = await secure.getItem('ssEakB64_Encrypted');
          if (wrapped) await keys.importEAK(legacyCrypto.decrypt(wrapped, password));
          state.clearAppUnlockFailures(); state.recordSuccessfulAppUnlock();
          await state.flushPersistence();
        } catch {
          keys.clearRuntimeKeys();
          throw new Error('notesStorageInvalid');
        }
        if (disposed) { keys.clearRuntimeKeys(); return; }
        records = parsed; folderRecords = parsedFolders;
        for (const note of records) if (note.sync_pending) state.markPendingMutation(note.id, 'update', Number(note.last_modified));
        state.setNotesAppPassword(password);
        state.setDecryptedNotes(JSON.stringify(records));
        await auth.initializeAuthState({ refresh: false }); emit(); void sync().catch(() => undefined);
      });
    },
    async generateRecovery(password: string) { return identity.generateRecoveryCode(password); },
    async upgradeIdentity(currentPassword: string, newPassword: string, confirm: () => Promise<string>) {
      if (!user || Number(user.auth_version) === 2 || snapshot().appLocked) throw new Error('notesLocked');
      if (newPassword.length < 8 || newPassword === currentPassword) throw new Error('Use a different password with at least 8 characters.');
      await sync();
      if (!navigator.onLine || syncing || failure || (await outbox.getAll()).length || records.some(note => note.sync_pending)) {
        throw new Error('syncPending');
      }
      const ownerId = String(user.id);
      const session = await identity.enroll(newPassword, confirm, async bundle => {
        // Verify the authoritative envelope, not potentially stale cached login metadata.
        if (bundle?.crypto_version !== 'v1' || bundle.kdf_params?.algo !== 'PBKDF2' || bundle.kdf_params.hash !== 'SHA-256' || !Number.isSafeInteger(bundle.kdf_params.iters) || bundle.kdf_params.iters < 1 || bundle.kdf_params.iters > 10000000 || !bundle.kdf_salt || !bundle.eak) throw new Error('identityLegacyKeyUnavailable');
        let opened;
        try { opened = await extractPlainEAK(currentPassword, bundle); }
        catch (error) {
          if (error instanceof DOMException && error.name === 'OperationError') throw new Error('wrongPassword');
          throw new Error('identityLegacyKeyUnavailable');
        }
        try {
          await keys.withEak(async root => {
            if (String(user?.id) !== ownerId || btoa(String.fromCharCode(...root)) !== opened.eakB64) throw new Error('identityLegacyKeyUnavailable');
          });
        } finally { opened.eakBytes.fill(0); }
      });
      try {
        if (String(user?.id) !== ownerId) throw new Error('identityAccountSwitchRequiresLogout');
        await auth.prepareProtectedSession(session);
        user = identity.sessionResponse(session)['user'];
        await secure.setItem('ssUser', JSON.stringify(user));
        await secure.setItem('ssToken', session.token);
        await auth.initializeAuthState();
        emit();
      } finally { session.rootKey.fill(0); }
      await sync();
      try { return { recoveryCode: await identity.generateRecoveryCode(newPassword) }; }
      catch { return { recoveryCode: null }; }
    },
    async deleteAccount(password: string) {
      if (Number(user?.auth_version) === 2) await identity.deleteAccount(password);
      else await firstValueFrom(auth.deleteAccount(password));
      await outbox.clear(); pendingDeletes.clear(); await disk.remove('notes.design.pending-deletes.v1'); await disk.remove('notes.design.folders-pending.v1'); auth.clearAuthenticationState();
      for (const key of ['ssToken','ssUser','ssEakB64','ssEakB64_Encrypted']) await secure.removeItem(key);
      await identity.clearSession(); keys.clearRuntimeKeys(); notePasswords.clear();
      user = null; records = []; folderRecords = []; await persist(); emit();
    },
    async createSecret(noteId: string) {
      const note = records.find(item => item.id === String(noteId));
      if (!note) throw new Error('noteNotFound');
      if (note.protected && !notePasswords.has(note.id)) throw new Error('notesLocked');
      const body = note.protected ? legacyCrypto.decrypt(note.text, notePasswords.get(note.id)!) : note.text;
      const secretKey = crypto.randomUUID();
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-512', new TextEncoder().encode(secretKey)));
      const secret = new Secret();
      secret.id = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
      secret.expires_at = '0';
      secret.message = legacyCrypto.encrypt(plainText(body), secretKey);
      const result = await firstValueFrom(secrets.create(secret).pipe(timeout(15000)));
      if (!result?.id) throw new Error('secretCreateFailed');
      return { id: String(result.id), url: 'https://stellarsecret.io/' + secretKey };
    },
    async revokeSecret(id: string) { await firstValueFrom(secrets.delete(id).pipe(timeout(15000))); },
    async preferences(value?: any) {
      if (value !== undefined) {
        if ([1, 5, 15, 30, 60, 120].includes(value.autoLock)) state.setAppLockTimeoutMinutes(value.autoLock);
        if (typeof value.privacy === 'boolean') state.setPrivacyModeEnabled(value.privacy);
        if ([0, 30, 60, 120].includes(value.clipboard)) state.setClipboardAutoClearSeconds(value.clipboard);
        if (typeof value.wipe === 'number') state.setAppWipeAfterDays(state.appHasPasswordChallenge() ? value.wipe : 0);
        if (['light', 'dark', 'system'].includes(value.appearance)) await disk.set('ssAppearanceMode', value.appearance);
        await disk.set('notes.design.preferences.v1', value);
        await state.flushPersistence();
      }
      const cached = value === undefined ? initialPreferences : null;
      initialPreferences = null;
      const [savedValue, appearance] = await (cached || Promise.all([disk.get('notes.design.preferences.v1'), disk.get('ssAppearanceMode')]));
      const saved = savedValue || {};
      if (!cached) biometric = await biometricStatus().catch(() => biometric);
      capabilities.biometric = biometric.available || biometric.enabled;
      return { ...saved, screenshot: screenshotEnabled, biometric: biometric.enabled, autoLock: state.getAppLockTimeoutMinutes(), wipe: state.getAppWipeAfterDays(),
        privacy: state.isPrivacyModeEnabled(), clipboard: state.getClipboardAutoClearSeconds(),
        ...(['light', 'dark', 'system'].includes(appearance) ? { appearance } : {}) };
    },
    dispose() { clearBackupPreview(); disposed = true; void backListener?.remove(); void appStateListener?.remove(); document.removeEventListener('visibilitychange', visibilityChanged); loginSubscription.unsubscribe(); keys.clearRuntimeKeys(); notePasswords.clear(); records = []; folderRecords = []; user = null; auth.clearAuthenticationState(); clearTimeout(syncTimer); clearInterval(poll); clearInterval(retryTimer); realtime.dispose(); window.removeEventListener('stellar:notes-changed', refresh); window.removeEventListener('online', refresh); window.removeEventListener('offline', showOfflineState); },
  };
  const loginSubscription = auth.loginState$.subscribe(() => emit());
  emit();
  if (auth.isLoggedIn || user) void sync().catch(() => undefined);
  return runtime;
}
