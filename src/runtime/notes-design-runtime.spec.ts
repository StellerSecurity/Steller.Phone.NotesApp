import { firstValueFrom, of, throwError, Subject } from 'rxjs';
import { createBrowserHttpClient, createRuntime } from './notes-design-runtime';
import { RealtimeNotesService, validRealtimeGrant } from '../app/services/realtime-notes.service';
import { CryptoKeyService } from '../app/services/crypto-key.service';
import { packCipherBlob, unpackCipherBlob } from '@stellarsecurity/stellar-crypto';
import { createVault, exportServerBundleFromHeader, extractPlainEAK } from '@stellarsecurity/stellar-crypto';
import { IdentityAuthService } from '../app/services/identity-auth.service';
import { AuthService } from '../app/services/auth.service';
import { BackgroundNotesSyncService } from '../app/services/background-notes-sync.service';
import { LocalAccountProfiles } from './local-account-profiles';
import { CryptoService } from '../app/services/crypto.service';

describe('Browser HTTP transport', () => {
  it('creates the default transport outside an Angular application and performs XHR', async () => {
    const http = createBrowserHttpClient();
    try {
      await firstValueFrom(http.get(location.origin + '/__stellar_http_transport_probe__'));
      fail('Expected the local test server to return 404');
    } catch (error: any) {
      expect(error.status).toBe(404);
    }
  });
});

describe('Original design with existing Notes services', () => {
  const root = btoa('x'.repeat(32));
  let storage: Map<string, any>;
  let secure: Map<string, string>;
  let remote: Map<string, any>;
  let remoteFolders: any[];
  let http: any;
  let runtime: any;
  let disk: any;
  let snapshots: any[];
  let sockets: any[];
  let nativeWebSocket: typeof WebSocket;
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  async function waitFor(condition: () => boolean) {
    for (let i = 0; i < 100; i++) { if (condition()) return; await sleep(10); }
    throw new Error('Expected service update did not arrive');
  }
  const note = (title = 'Private title', html = '<p>Private content</p>') => ({ id: '5b56bdf6-bf29-4306-bf2f-d6f69bd9f7ae', title, html, body: 'Private content', folder: '', pin: false, star: false, locked: false });
  const backupTestCode = '7'.repeat(30);
  const fakeBackupCrypto = async (_op: string, _text: string) => JSON.stringify({format:'stellar-notes-backup',version:1,kdf:'argon2id13',memlimit:268435456,opslimit:3,cipher:'xchacha20poly1305-ietf',salt:btoa('s'.repeat(16)),nonce:btoa('n'.repeat(24)),ciphertext:btoa('synthetic authenticated ciphertext')});
  async function start(background = false, extra: any = {}) {
    runtime = await createRuntime(value => snapshots.push(value), { http, storage: disk, background, backupCrypto: fakeBackupCrypto, ...extra,
      secure: { getItem: async (key: string) => secure.get(key) || null,
        setItem: async (key: string, value: string) => { secure.set(key, value); }, removeItem: async (key: string) => { secure.delete(key); }, clear: async () => { secure.clear(); } } as any });
    if (extra.waitForStartup !== false && runtime.snapshot().syncing) await runtime.sync();
  }
  beforeEach(() => {
    storage = new Map(); secure = new Map(); remote = new Map(); remoteFolders = []; snapshots = []; sockets = [];
    for (const key of ['notes','folders','app_password_challenge']) localStorage.removeItem(key);
    disk = { create: async () => disk, get: async (key: string) => structuredClone(storage.get(key) ?? null),
      set: async (key: string, value: any) => { storage.set(key, structuredClone(value)); }, remove: async (key: string) => { storage.delete(key); }, clear: async () => { storage.clear(); } };
    http = { post: jasmine.createSpy('post').and.callFake((url: string, body: any) => {
      if (url.endsWith('/realtime')) {
        const grant = { enabled: true, expires_at: Date.now() + 60000, url: 'wss://stellar-notes-realtime-prod.webpubsub.azure.com/client/hubs/notes?access_token=synthetic-grant' };
        expect(validRealtimeGrant(grant)).toBeTrue(); return of(grant);
      }
      if (url.endsWith('/upload')) {
        for (const item of body.notes) {
          const existing = remote.get(item.id);
          if (existing?.deleted && !item.deleted) return throwError(() => ({ status: 409 }));
          if (existing && Number(item.last_modified) < Number(existing.last_modified)) return throwError(() => ({ status: 409 }));
          if (existing && existing.edit_session !== item.edit_session && item.base_version !== existing.last_modified) return throwError(() => ({ status: 409 }));
        }
        for (const item of body.notes) { const { deleted_at, ...stored } = item; remote.set(item.id, stored); }
        return of({ note_ack_v1: true });
      }
      if (url.endsWith('/sync-plan')) { for (const id of body.deleted_ids || []) remote.set(id, { id, text: '', title: '', deleted: true, last_modified: Date.now() }); return of({}); }
      if (url.endsWith('/download')) return of({ notes: [...remote.values()].filter(note => note.deleted || body.known_notes?.[note.id] !== note.last_modified), folders: remoteFolders });
      throw new Error('Unexpected HTTP request: ' + url);
    }) };
  });
  afterEach(() => { runtime?.dispose(); if (nativeWebSocket) window.WebSocket = nativeWebSocket; });
  function signedIn() {
    secure.set('ssToken', 'a'.repeat(40)); secure.set('ssEakB64', root); secure.set('ssAuthVersion', '1');
    secure.set('ssUser', JSON.stringify({ id: '123', email: 'runtime@example.invalid', auth_version: 1 }));
  }
  function renewableSession(expiresAt: string) {
    signedIn();
    secure.set('ssAuthVersion', '2');
    secure.set('ssToken', '1|' + 'a'.repeat(40));
    secure.set('ssUser', JSON.stringify({ id: '123', email: 'runtime@example.invalid', auth_version: 2 }));
    secure.set('ssIdentitySession', JSON.stringify({ accountId: '123', email: 'runtime@example.invalid', tokenId: '1',
      expiresAt, refreshToken: 'a'.repeat(32) + '.' + 'b'.repeat(43), refreshExpiresAt: new Date(Date.now() + 86400000).toISOString() }));
  }
  it('repairs an interrupted rotation on startup without requiring a manual sync', async () => {
    renewableSession(new Date(Date.now()+900000).toISOString());
    const next='2|'+'b'.repeat(40),meta=JSON.parse(secure.get('ssIdentitySession')!);
    secure.set('ssIdentitySession',JSON.stringify({...meta,tokenId:'2',accessToken:next,previousTokenId:'1'}));
    storage.set('notes',JSON.stringify([{id:note().id,title:'Cached during rotation',text:'<p>Keep this</p>',last_modified:100,base_version:100}]));
    await start(false,{waitForStartup:false});
    await waitFor(()=>secure.get('ssToken')===next&&http.post.calls.allArgs().some((args:any[])=>args[0].endsWith('/download')));
    expect(runtime.snapshot().notes[0].html).toBe('<p>Keep this</p>');
    const download=http.post.calls.allArgs().find((args:any[])=>args[0].endsWith('/download'));
    expect(download[2].headers.get('Authorization')).toBe('Bearer '+next);
    expect(secure.get('ssEakB64')).toBe(root);
  });
  for (const failFirstWrite of [false, true]) it('saves prefetched encrypted changes offline before acknowledging: write failure=' + failFirstWrite, async () => {
    renewableSession(new Date(Date.now() - 1000).toISOString());
    spyOnProperty(navigator,'onLine','get').and.returnValue(false);
    const keys=new CryptoKeyService(); await keys.importEAK(root);
    const id=note().id, folderId=crypto.randomUUID();
    const html='<p>From another device</p><p><br></p><p><br></p><p>Kept offline</p>';
    const folder=packCipherBlob(await keys.encryptText('Background folder',folderId+'#folder-name'));
    const remoteNote={id,title:packCipherBlob(await keys.encryptText('Background arrival',id+'#title')),
      text:packCipherBlob(await keys.encryptText(html,id)),folder_id:folderId,folder,last_modified:Date.now(),base_version:0};
    let pending=true, fail=failFirstWrite;
    spyOn(BackgroundNotesSyncService.prototype,'readDownloaded').and.callFake(async()=>pending
      ? {responses:[{notes:[remoteNote],folders:[{id:folderId,name:folder,last_modified:Date.now()}]}],receipt:'a'.repeat(64)} : {responses:[]});
    const originalSet=disk.set;
    disk.set=async(key:string,value:any)=>{if(key==='notes'&&fail){throw Error('synthetic disk failure');}return originalSet(key,value)};
    const ack=spyOn(BackgroundNotesSyncService.prototype,'acknowledgeDownloaded').and.callFake(async receipt=>{
      expect(receipt).toBe('a'.repeat(64));
      expect(JSON.parse(storage.get('notes'))[0].text).toBe(html);
      expect(JSON.parse(storage.get('folders'))[0].name).toBe('Background folder');
      pending=false;
    });
    await start(false,{waitForStartup:false});
    if(failFirstWrite){await expectAsync(runtime.sync()).toBeRejected();expect(ack).not.toHaveBeenCalled();expect(pending).toBeTrue();fail=false;}
    await runtime.sync();
    expect(ack).toHaveBeenCalled();expect(pending).toBeFalse();expect(http.post).not.toHaveBeenCalled();
    expect(runtime.snapshot().notes[0].html).toBe(html);
    expect(runtime.snapshot().notes[0].folder).toBe('Background folder');
    runtime.dispose();await start();
    expect(runtime.snapshot().notes[0].html).toBe(html);
  });
  it('reuses unchanged previews but preserves new content and intentional empty lines', async () => {
    await start();
    const html = '<p>First &amp; second</p><p><br></p><p><br></p><p>Last</p>';
    await runtime.save([note('Original', html)], []);
    const parser = spyOn(DOMParser.prototype, 'parseFromString').and.callThrough();
    const first = runtime.snapshot();
    const initialParses = parser.calls.count();
    for (let i = 0; i < 10; i++) expect(runtime.snapshot()).toEqual(first);
    expect(parser.calls.count()).toBe(initialParses);
    expect(first.notes[0].html).toBe(html);
    await runtime.save([{ ...first.notes[0], html: '<p>Changed</p><p><br></p>' }], []);
    const changed = runtime.snapshot().notes[0];
    expect(changed.body).toBe('Changed');
    expect(changed.html).toBe('<p>Changed</p><p><br></p>');
    runtime.dispose(); await start();
    expect(runtime.snapshot().notes[0].html).toBe(changed.html);
  });
  it('leaves background ciphertext staged while app-locked and imports it only after offline unlock', async () => {
    signedIn();await start();await runtime.save([note()],[]);await runtime.sync();
    await runtime.setAppLock('background-app-code');await runtime.lockApp();
    spyOnProperty(navigator,'onLine','get').and.returnValue(false);
    const keys=new CryptoKeyService();await keys.importEAK(root);
    const id=crypto.randomUUID(),html='<p>Available after unlocking</p><p><br></p>';
    const read=spyOn(BackgroundNotesSyncService.prototype,'readDownloaded').and.resolveTo({receipt:'b'.repeat(64),responses:[{folders:[],notes:[{
      id,last_modified:Date.now(),title:packCipherBlob(await keys.encryptText('Locked background arrival',id+'#title')),
      text:packCipherBlob(await keys.encryptText(html,id))}]}]});
    const ack=spyOn(BackgroundNotesSyncService.prototype,'acknowledgeDownloaded').and.resolveTo();
    await runtime.sync();expect(read).not.toHaveBeenCalled();expect(ack).not.toHaveBeenCalled();
    expect(runtime.snapshot().notes).toEqual([]);
    await expectAsync(runtime.unlockApp('incorrect-code')).toBeRejectedWithError('wrongPassword');
    expect(read).not.toHaveBeenCalled();
    await runtime.unlockApp('background-app-code');await runtime.sync();
    expect(runtime.snapshot().notes.find((n:any)=>n.id===id).html).toBe(html);
    expect(ack).toHaveBeenCalledWith('b'.repeat(64));
    expect(storage.get('notes')).not.toContain('Available after unlocking');
  });
  it('does not retain an unlocked note preview after locking', async () => {
    await start(); await runtime.save([note()], []);
    await runtime.protectNote(note().id, 'preview-password');
    await runtime.save([{ ...note(), locked: true }], []);
    expect(runtime.snapshot().notes[0].body).toBe('Private content');
    runtime.lockNote(note().id);
    expect(runtime.snapshot().notes[0].body).toBe('');
    expect(runtime.snapshot().notes[0].html).toBe('');
    runtime.unlockNote(note().id, 'preview-password');
    expect(runtime.snapshot().notes[0].body).toBe('Private content');
  });
  it('reserves fast polling for retries, retains fallback polling, and pauses both while backgrounded', async () => {
    signedIn();
    spyOn(RealtimeNotesService.prototype, 'init').and.stub();
    const connected = spyOnProperty(RealtimeNotesService.prototype, 'isConnected', 'get').and.returnValue(true);
    const intervals = spyOn(window, 'setInterval').and.callThrough();
    let appState: (state: { isActive: boolean }) => void = () => undefined;
    await start(true, { appLifecycle: { addListener: async (_: string, listener: typeof appState) => {
      appState = listener; return { remove() {} };
    } } });
    const retry = intervals.calls.allArgs().find(args => args[1] === 10000)![0] as () => void;
    const fallback = intervals.calls.allArgs().find(args => args[1] === 30000)![0] as () => void;
    const downloads = () => http.post.calls.allArgs().filter((args: any[]) => args[0].endsWith('/download')).length;
    const initial = downloads();
    retry(); await sleep(30);
    expect(downloads()).toBe(initial);
    fallback(); await waitFor(() => downloads() === initial + 1);
    await waitFor(() => !runtime.snapshot().syncing);
    http.post.and.returnValue(throwError(() => ({ status: 503 })));
    await expectAsync(runtime.sync()).toBeRejected();
    expect(runtime.snapshot().failure).toBe('syncFailed');
    http.post.and.returnValue(of({ notes: [], folders: [] }));
    const failed = downloads();
    retry(); await waitFor(() => downloads() === failed + 1);
    await waitFor(() => !runtime.snapshot().syncing);
    expect(runtime.snapshot().failure).toBe('');
    appState({ isActive: false }); retry(); fallback(); await sleep(300);
    expect(downloads()).toBe(failed + 1);
    appState({ isActive: true }); await waitFor(() => downloads() === failed + 2);
    await waitFor(() => !runtime.snapshot().syncing);
    connected.and.returnValue(false);
    retry(); await waitFor(() => downloads() === failed + 3);
    expect(runtime.snapshot().loggedIn).toBeTrue();
  });
  for (const remaining of [-60000, 30000]) it('opens cached notes before stalled renewal; access lifetime remaining: ' + remaining, async () => {
    const html = '<p>First line</p><p><br></p><p><br></p><p>Last line</p>';
    await start(); await runtime.save([{ ...note('Saved on this phone', html), folder: 'Personal' }], ['Personal']);
    runtime.dispose(); snapshots = [];
    renewableSession(new Date(Date.now() + remaining).toISOString());
    const blocked = new Subject<any>();
    http.post.and.callFake((url: string, body: any) => {
      if (url.endsWith('/refresh')) return blocked;
      if (url.endsWith('/upload')) { for (const item of body.notes) remote.set(item.id, item); return of({ note_ack_v1: true }); }
      if (url.endsWith('/download')) return of({ notes: [...remote.values()], folders: [] });
      if (url.endsWith('/sync-plan')) return of({});
      throw new Error('Unexpected request: ' + url);
    });
    try {
      // The refresh never replies until AFTER the local screen and editing
      // are available. The old startup path times out this assertion.
      await Promise.race([start(false, { waitForStartup: false }), sleep(1000).then(() => { throw Error('Local startup waited for network'); })]);
      await waitFor(() => http.post.calls.allArgs().some((args: any[]) => args[0].endsWith('/refresh')));
      expect(snapshots[0].notes[0].title).toBe('Saved on this phone');
      expect(runtime.snapshot().notes[0].html).toBe(html);
      expect(runtime.snapshot().folders).toEqual(['Personal']);
      const edited = { ...runtime.snapshot().notes[0], title: 'Edited while renewal stalled' };
      await Promise.race([runtime.save([edited], ['Personal']), sleep(1000).then(() => { throw Error('Local save waited for network'); })]);
      expect(JSON.parse(storage.get('notes'))[0].title).toBe(edited.title);
      blocked.next({ accountId: '123', token: '2|' + 'c'.repeat(40), expiresAt: new Date(Date.now() + 900000).toISOString(),
        refreshToken: 'c'.repeat(32) + '.' + 'd'.repeat(43), refreshExpiresAt: new Date(Date.now() + 86400000).toISOString() });
      blocked.complete(); await runtime.sync();
      await waitFor(() => remote.has(edited.id));
      const keys = new CryptoKeyService(); await keys.importEAK(root);
      expect(await keys.decryptText(unpackCipherBlob(remote.get(edited.id).title), edited.id + '#title')).toBe(edited.title);
      expect(runtime.snapshot().notes[0].html).toBe(html);
    } finally { blocked.error({ status: 503 }); }
  });
  it('unlocks cached notes locally before an expired session can renew', async () => {
    await start(); await runtime.save([note('Locked local note')], ['Personal']);
    await runtime.setAppLock('local-password'); await runtime.lockApp(); runtime.dispose();
    renewableSession('2000-01-01T00:00:00Z');
    const blocked = new Subject<any>();
    http.post.and.callFake((url: string) => {
      if (url.endsWith('/refresh')) return blocked;
      throw new Error('No network data request expected: ' + url);
    });
    try {
      await Promise.race([start(false, { waitForStartup: false }), sleep(1000).then(() => { throw Error('Locked startup waited for network'); })]);
      expect(runtime.snapshot().appLocked).toBeTrue();
      expect(runtime.snapshot().notes).toEqual([]);
      await expectAsync(runtime.unlockApp('incorrect-password')).toBeRejectedWithError('wrongPassword');
      expect(runtime.snapshot().appLocked).toBeTrue();
      await Promise.race([runtime.unlockApp('local-password'), sleep(1000).then(() => { throw Error('Local unlock waited for network'); })]);
      expect(runtime.snapshot().appLocked).toBeFalse();
      expect(runtime.snapshot().notes[0].title).toBe('Locked local note');
      expect(runtime.snapshot().notes[0].html).toBe('<p>Private content</p>');
      blocked.error({ status: 503 }); await runtime.sync();
      expect(runtime.snapshot().notes[0].title).toBe('Locked local note');
    } finally { blocked.error({ status: 503 }); }
  });
  it('reopens and edits cached notes with no internet and a failed session renewal', async () => {
    await start(); await runtime.save([{ ...note('Available offline'), folder: 'Personal' }], ['Personal']); runtime.dispose();
    renewableSession('2000-01-01T00:00:00Z');
    const online = spyOnProperty(navigator, 'onLine', 'get').and.returnValue(false);
    http.post.calls.reset();
    await start(false, { waitForStartup: false });
    expect(http.post).not.toHaveBeenCalled();
    expect(runtime.snapshot().notes[0].title).toBe('Available offline');
    const edited = { ...runtime.snapshot().notes[0], html: '<p>Offline edit</p><p><br></p><p>Keep this spacing</p>' };
    await runtime.save([edited], ['Personal']); runtime.dispose();
    http.post.and.returnValue(throwError(() => ({ status: 503 })));
    online.and.returnValue(true);
    await start(false, { waitForStartup: false }); await runtime.sync();
    expect(runtime.snapshot().notes[0].html).toBe(edited.html);
    expect(runtime.snapshot().folders).toEqual(['Personal']);
    expect(JSON.parse(storage.get('notes'))[0].sync_pending).toBeTrue();
  });
  it('fetches immediately on cold start and resumes once across native and browser signals', async () => {
    signedIn();
    let appState: (state: { isActive: boolean }) => void = () => undefined;
    const remove = jasmine.createSpy('remove');
    await start(false, { appLifecycle: { addListener: async (_name: string, listener: typeof appState) => {
      appState = listener; return { remove };
    } } });
    const downloads = () => http.post.calls.allArgs().filter((args: any[]) => args[0].endsWith('/download')).length;
    expect(downloads()).toBe(1);
    await runtime.save([note()], ['Personal']); await runtime.sync();
    const view = runtime.snapshot().notes[0];
    const keys = new CryptoKeyService(); await keys.importEAK(root);
    remote.set(view.id, { ...remote.get(view.id), last_modified: Date.now() + 1000,
      title: packCipherBlob(await keys.encryptText('Changed while away', view.id + '#title')) });
    const before = downloads();
    appState({ isActive: false }); appState({ isActive: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => runtime.snapshot().notes[0]?.title === 'Changed while away');
    expect(downloads()).toBe(before + 1);
    expect(runtime.snapshot().folders).toContain('Personal');
    runtime.dispose(); expect(remove).toHaveBeenCalledTimes(1);
    const disposed = downloads(); appState({ isActive: false }); appState({ isActive: true });
    await sleep(20); expect(downloads()).toBe(disposed);
  });
  it('refreshes after a resume during an in-flight sync without overlapping downloads', async () => {
    signedIn(); await start(); await runtime.sync();
    let appState: (state: { isActive: boolean }) => void = () => undefined;
    runtime.dispose();
    await start(false, { appLifecycle: { addListener: async (_: string, listener: typeof appState) => {
      appState = listener; return { remove() {} };
    } } });
    await runtime.sync();
    const blocked = new Subject<any>(); let downloads = 0;
    http.post.and.callFake((url: string) => {
      if (url.endsWith('/download') && ++downloads === 1) return blocked;
      return of({ notes: [], folders: [] });
    });
    const active = runtime.sync(); await waitFor(() => downloads === 1);
    appState({ isActive: false }); appState({ isActive: true }); appState({ isActive: true });
    expect(downloads).toBe(1);
    blocked.next({ notes: [], folders: [] }); blocked.complete(); await active;
    await waitFor(() => downloads === 2); expect(downloads).toBe(2);
  });
  it('retains edits made while startup download is pending and syncs them afterward', async () => {
    signedIn();
    const blocked = new Subject<any>();
    let downloadCalls = 0;
    http.post.and.callFake((url: string, body: any) => {
      if (url.endsWith('/download') && ++downloadCalls === 1) return blocked;
      if (url.endsWith('/upload')) { for (const item of body.notes) remote.set(item.id, item); return of({ note_ack_v1: true }); }
      return of({ notes: [...remote.values()], folders: [] });
    });
    await start(false, { waitForStartup: false }); await waitFor(() => downloadCalls === 1);
    const view = note('Typed during startup', '<p>Keep me</p><p><br></p>');
    await runtime.save([view], ['Local folder']);
    expect(runtime.snapshot().notes[0].title).toBe(view.title);
    blocked.next({ notes: [], folders: [] }); blocked.complete();
    await waitFor(() => remote.has(view.id) && downloadCalls >= 2);
    expect(runtime.snapshot().notes[0].title).toBe(view.title);
    expect(runtime.snapshot().notes[0].html).toBe(view.html);
    expect(runtime.snapshot().folders).toContain('Local folder');
  });
  const importPayload = () => ({format:'stellar-notes-export',version:1,exportedAt:new Date().toISOString(),
    notes:[{id:'same-source',folderId:'source-folder',folder:'Personal',pinned:true,favorite:false,deleted:false,deletedAt:null,lastModified:1,locked:false,title:'Imported',html:'<p><br></p><p>Line one</p><p><br></p><p><br></p><p>Last</p><p><br></p>'}],
    folders:[{id:'source-folder',name:'Personal',deleted:false,lastModified:1}]});
  it('keeps the encrypted library through repeated lock callbacks and a restart', async () => {
    await start();
    const view = note('Lock once', '<p><br></p><p>Keep this</p><p><br></p>');
    await runtime.save([view], ['Saved folder']);
    await runtime.setAppLock('local-password');
    await runtime.lockApp();
    const before = [storage.get('notes'), storage.get('folders')];
    await runtime.lockApp();
    expect([storage.get('notes'), storage.get('folders')]).toEqual(before);
    runtime.dispose(); await start();
    await runtime.unlockApp('local-password');
    expect(runtime.snapshot().notes[0].html).toBe(view.html);
    expect(runtime.snapshot().folders).toEqual(['Saved folder']);
  });
  it('ignores a delayed lock request after protection was disabled', async () => {
    await start(); await runtime.save([note()], []);
    await runtime.setAppLock('local-password'); await runtime.setAppLock(null);
    await runtime.lockApp();
    expect(runtime.snapshot().notes.map((n:any) => n.title)).toEqual([note().title]);
    expect(runtime.snapshot().appLocked).toBeFalse();
  });
  for (const damaged of ['folders', 'account']) it('does not count a valid app password as a failed guess if another read fails: ' + damaged, async () => {
    signedIn(); await start(); await runtime.save([note()], ['Local']); await runtime.sync();
    await runtime.setAppLock('local-password'); await runtime.lockApp(); runtime.dispose();
    const original = storage.get('notes'), folders = storage.get('folders'), wrapped = secure.get('ssEakB64_Encrypted')!;
    if (damaged === 'folders') storage.set('folders', 'unreadable-collection');
    else secure.set('ssEakB64_Encrypted', 'unreadable-key');
    storage.set('failedAttemptsApp', '19'); await start();
    await expectAsync(runtime.unlockApp('local-password')).toBeRejectedWithError('notesStorageInvalid');
    expect(runtime.snapshot().appLocked).toBeTrue();
    expect(storage.get('notes')).toBe(original);
    expect(storage.get('failedAttemptsApp')).toBe('19');
    expect(secure.has('ssToken')).toBeTrue();
    runtime.dispose(); storage.set('folders', folders); secure.set('ssEakB64_Encrypted', wrapped);
    await start(); await runtime.unlockApp('local-password'); await runtime.sync();
    expect(runtime.snapshot().notes[0].html).toBe(note().html);
  });
  it('keeps a newer local version when the offline inbox still contains an older removal', async () => {
    signedIn(); spyOnProperty(navigator,'onLine','get').and.returnValue(false);
    storage.set('notes', JSON.stringify([{id:note().id, title:'Newer', text:'<p>Newer</p>', base_version:200, last_modified:200}]));
    spyOn(BackgroundNotesSyncService.prototype,'readDownloaded').and.resolveTo({responses:[{notes:[
      {id:note().id, deleted:true, text:'', last_modified:100}
    ]}], receipt:'c'.repeat(64)});
    await start();
    expect(runtime.snapshot().notes.map((n:any) => n.title)).toEqual(['Newer']);
    expect(JSON.parse(storage.get('notes'))[0]?.last_modified).toBe(200);
  });
  it('keeps a damaged incoming change for retry without blocking another note or overwriting local content', async () => {
    signedIn(); await start(); await runtime.save([note()], []); await runtime.sync();
    const keys = new CryptoKeyService(); await keys.importEAK(root);
    const id = note().id, second = crypto.randomUUID(), version = Date.now()+1000;
    const valid = {id:second, last_modified:version, text:packCipherBlob(await keys.encryptText('<p>Other note</p>',second))};
    const changed = {...remote.get(id),last_modified:version,text:'incomplete'};
    spyOnProperty(navigator,'onLine','get').and.returnValue(false);
    const inbox = spyOn(BackgroundNotesSyncService.prototype,'readDownloaded').and.resolveTo({
      responses:[{notes:[changed,valid]}], receipt:'f'.repeat(64)
    });
    const ack = spyOn(BackgroundNotesSyncService.prototype,'acknowledgeDownloaded').and.resolveTo();
    await expectAsync(runtime.sync()).toBeRejected();
    expect(runtime.snapshot().failure).toBe('syncFailed');
    expect(ack).not.toHaveBeenCalled();
    const saved = JSON.parse(storage.get('notes'));
    expect(saved.find((n:any)=>n.id===id)?.text).toBe(note().html);
    expect(saved.find((n:any)=>n.id===second)?.text).toBe('<p>Other note</p>');
    changed.text=packCipherBlob(await keys.encryptText('<p>Repaired</p>',id));
    inbox.and.resolveTo({responses:[{notes:[changed,valid]}],receipt:'a'.repeat(64)});
    await runtime.sync();
    expect(runtime.snapshot().notes.length).toBe(2);
    expect(runtime.snapshot().notes.find((n:any)=>n.id===id)?.html).toBe('<p>Repaired</p>');
    expect(ack).toHaveBeenCalledTimes(1);
  });
  it('keeps a staged edit available offline while the editor holds an unsaved change', async () => {
    signedIn(); await start(); await runtime.save([note()], []); await runtime.sync();
    const keys = new CryptoKeyService(); await keys.importEAK(root);
    const id = note().id, newer = {...remote.get(id),last_modified:Date.now()+1000,
      text:packCipherBlob(await keys.encryptText('<p>Desktop edit</p>',id))};
    spyOnProperty(navigator,'onLine','get').and.returnValue(false);
    let available = true;
    spyOn(BackgroundNotesSyncService.prototype,'readDownloaded').and.callFake(async () => available
      ? {responses:[{notes:[newer]}],receipt:'b'.repeat(64)} : {responses:[]});
    const ack = spyOn(BackgroundNotesSyncService.prototype,'acknowledgeDownloaded').and.callFake(async () => { available = false; });
    runtime.markDirty(id); await runtime.sync();
    expect(runtime.snapshot().notes[0].html).toBe(note().html);
    expect(ack).not.toHaveBeenCalled();
    runtime.markDirty(id,false); await runtime.sync();
    expect(runtime.snapshot().notes[0].html).toBe('<p>Desktop edit</p>');
    expect(ack).toHaveBeenCalledTimes(1);
  });
  for (const restart of [false,true]) it('accepts a later desktop edit after a native upload without re-sending a completed draft, restart=' + restart, async () => {
    signedIn(); await start();
    const online = spyOnProperty(navigator,'onLine','get').and.returnValue(false);
    await runtime.save([note()], []);
    const op = storage.get('notes.sync.outbox.v1')[0];
    const keys = new CryptoKeyService(); await keys.importEAK(root);
    const id = note().id;
    remote.set(id, {...op.payload.notes[0],last_modified:op.payload.notes[0].last_modified+1000, edit_session:'desktop',
      text:packCipherBlob(await keys.encryptText('<p>After native upload</p>',id))});
    const completions = [op.opId];
    spyOn(BackgroundNotesSyncService.prototype,'consumeCompleted').and.callFake(async () => completions.splice(0));
    http.post.calls.reset(); online.and.returnValue(true);
    if (restart) { runtime.dispose(); await start(); }
    await runtime.sync();
    expect(http.post.calls.allArgs().filter((args:any[])=>args[0].endsWith('/upload')).length).toBe(0);
    expect(runtime.snapshot().notes[0].html).toBe('<p>After native upload</p>');
    expect(runtime.snapshot().conflicts).toEqual([]);
    expect(runtime.snapshot().failure).toBe('');
  });
  it('keeps a later phone edit pending when only the earlier native operation was acknowledged', async () => {
    signedIn(); await start(); spyOnProperty(navigator,'onLine','get').and.returnValue(false);
    await runtime.save([note('First')], []);
    const first = storage.get('notes.sync.outbox.v1')[0];
    await runtime.save([note('Second')], []);
    const completions = [first.opId];
    spyOn(BackgroundNotesSyncService.prototype,'consumeCompleted').and.callFake(async () => completions.splice(0));
    await runtime.sync();
    expect(runtime.snapshot().notes[0].title).toBe('Second');
    expect(runtime.snapshot().notes[0].acknowledgedVersion).not.toBeGreaterThan(first.payload.notes[0].last_modified);
    expect(storage.get('notes.sync.outbox.v1').length).toBe(1);
    expect(storage.get('notes.sync.outbox.v1')[0].payload.notes[0].last_modified).toBeGreaterThan(first.payload.notes[0].last_modified);
  });
  it('imports checked and unchecked items with original line spacing and safe formatting across reopen', async () => {
    const payload = importPayload();
    const before = '<p><br></p><p><strong>Checklist</strong></p><p><br></p><p><br></p>';
    const after = '<p>End</p><p><br></p>';
    payload.notes[0].html = before + '<ul class="checklist">'
      + '<li data-checked="true"><span class="check-toggle">old control</span><em>First</em></li>'
      + '<li data-checked="false">Second</li></ul>' + after;
    await start(false, {backupCrypto:async () => JSON.stringify(payload)});
    const preview = await runtime.inspectBackup('synthetic',backupTestCode);
    await runtime.importBackup(preview.token);
    runtime.dispose(); await start();
    expect(runtime.snapshot().notes[0].html).toBe(before
      + '<ul data-checked="true"><li><em>First</em></li></ul>'
      + '<ul data-checked="false"><li>Second</li></ul>' + after);
  });
  it('restores legacy folder membership by its unique name when an older backup has no folder ID', async () => {
    const payload = importPayload();
    await start(false, {backupCrypto:async () => JSON.stringify({...payload, notes:[{...payload.notes[0],folderId:null}]})});
    const preview = await runtime.inspectBackup('synthetic',backupTestCode);
    await runtime.importBackup(preview.token);
    runtime.dispose(); await start();
    expect(runtime.snapshot().notes[0].folder).toBe('Personal');
    expect(JSON.parse(storage.get('notes'))[0].folder_id).toBe(JSON.parse(storage.get('folders'))[0].id);
  });
  it('previews import without changes and imports copies without replacing originals or duplicating matching folders',async()=>{
    const payload=importPayload();await start(false,{backupCrypto:async()=>JSON.stringify(payload)});await runtime.save([note()],['Personal']);
    const before=runtime.snapshot().notes[0];
    const preview=await runtime.inspectBackup('synthetic-encrypted','1'.repeat(30));
    expect(runtime.snapshot().notes.length).toBe(1);expect(preview.notes).toBe(1);
    await runtime.importBackup(preview.token);
    const notes=runtime.snapshot().notes;expect(notes.length).toBe(2);expect(notes.find((n:any)=>n.id===before.id).html).toBe(before.html);
    const imported=notes.find((n:any)=>n.id!==before.id);expect(imported.id).not.toBe('same-source');expect(imported.html).toBe(payload.notes[0].html);
    expect(runtime.snapshot().folders).toEqual(['Personal']);
    await expectAsync(runtime.importBackup(preview.token)).toBeRejectedWithError('backupExpired');
  });
  it('cancelled, invalid and wrong-code backup imports do not modify the existing note',async()=>{
    let output:any=importPayload();await start(false,{backupCrypto:async()=>{if(output instanceof Error)throw output;return JSON.stringify(output);}});await runtime.save([note()],['Personal']);
    const before=JSON.stringify(runtime.snapshot().notes);
    let preview=await runtime.inspectBackup('synthetic','2'.repeat(30));runtime.discardBackup();await expectAsync(runtime.importBackup(preview.token)).toBeRejectedWithError('backupExpired');
    output=new Error('backupUnlockFailed');await expectAsync(runtime.inspectBackup('synthetic','2'.repeat(30))).toBeRejectedWithError('backupUnlockFailed');
    output={format:'wrong'};await expectAsync(runtime.inspectBackup('synthetic','2'.repeat(30))).toBeRejectedWithError('backupInvalid');
    expect(JSON.stringify(runtime.snapshot().notes)).toBe(before);
  });
  it('does not retain a late decrypted preview after cancellation',async()=>{
    let complete:(value:string)=>void=()=>{};const work=new Promise<string>(resolve=>complete=resolve);
    await start(false,{backupCrypto:()=>work});await runtime.save([note()],[]);
    const inspection=runtime.inspectBackup('synthetic','6'.repeat(30));runtime.discardBackup();complete(JSON.stringify(importPayload()));
    await expectAsync(inspection).toBeRejectedWithError('notesLocked');expect(runtime.snapshot().notes.length).toBe(1);
  });
  it('rolls back a failed local import without losing originals and allows retry',async()=>{
    await start(false,{backupCrypto:async()=>JSON.stringify(importPayload())});await runtime.save([note()],['Personal']);
    const stored=storage.get('notes');const preview=await runtime.inspectBackup('synthetic','5'.repeat(30));
    const original=disk.set;let failOnce=true;disk.set=async(key:string,value:any)=>{if(key==='notes'&&failOnce){failOnce=false;throw Error('syntheticDiskFull');}return original(key,value);};
    await expectAsync(runtime.importBackup(preview.token)).toBeRejected();expect(runtime.snapshot().notes.length).toBe(1);expect(storage.get('notes')).toBe(stored);
    await runtime.importBackup(preview.token);expect(runtime.snapshot().notes.length).toBe(2);
  });
  it('retains individually locked-note ciphertext and its separate code through backup import',async()=>{
    const payload:any=importPayload();const cryptoService=new CryptoService();
    payload.notes[0]={...payload.notes[0],locked:true,encrypted:{format:'cryptojs-aes-passphrase',title:cryptoService.encrypt('Locked import','NoteCode!'),html:cryptoService.encrypt('<p>Secret</p><p><br></p>','NoteCode!')}};
    delete payload.notes[0].title;delete payload.notes[0].html;
    await start(false,{backupCrypto:async()=>JSON.stringify(payload)});await runtime.save([note()],['Personal']);
    const preview=await runtime.inspectBackup('synthetic','3'.repeat(30));await runtime.importBackup(preview.token);
    const imported=runtime.snapshot().notes.find((n:any)=>n.locked);expect(imported).toBeDefined();
    expect(()=>runtime.unlockNote(imported.id,'wrong')).toThrowError('wrongPassword');expect(runtime.unlockNote(imported.id,'NoteCode!').text).toBe('<p>Secret</p><p><br></p>');
  });
  it('blocks commit while the app has been locked after import preview',async()=>{
    await start(false,{backupCrypto:async()=>JSON.stringify(importPayload())});await runtime.save([note()],[]);
    await runtime.setAppLock('AppCode!');const preview=await runtime.inspectBackup('synthetic','4'.repeat(30));await runtime.lockApp();
    await expectAsync(runtime.importBackup(preview.token)).toBeRejectedWithError('backupExpired');
  });
  it('rejects missing or invalid backup codes rather than exporting plaintext', async()=>{
    const launch=jasmine.createSpy('nativeBackup').and.resolveTo({saved:true});await start(false,{localExport:launch});await runtime.save([note()],[]);
    await expectAsync(runtime.saveEncryptedBackup()).toBeRejectedWithError('backupCodeInvalid');
    await expectAsync(runtime.saveEncryptedBackup(undefined,undefined,'1234')).toBeRejectedWithError('backupCodeInvalid');
    expect(launch).not.toHaveBeenCalled();expect(runtime.snapshot().notes.length).toBe(1);
  });
  it('pauses sync while local export is open and resumes afterward without changing note content', async () => {
    signedIn(); let close: () => void = () => undefined;
    const launch = jasmine.createSpy('localExport').and.callFake(() => new Promise<void>(resolve => { close = resolve; }));
    await start(false, { localExport: launch });
    await runtime.save([note()], ['Personal']); await runtime.sync();
    const before = runtime.snapshot(), rootKey = secure.get('ssEakB64');
    const exporting = runtime.saveEncryptedBackup(undefined, undefined, backupTestCode); await waitFor(() => launch.calls.count() === 1);
    await expectAsync(runtime.saveEncryptedBackup(undefined, undefined, backupTestCode)).toBeRejectedWithError('localExportPending');
    const downloads = () => http.post.calls.allArgs().filter((args: any[]) => args[0].endsWith('/download')).length;
    const count = downloads(); await runtime.sync(); expect(downloads()).toBe(count);
    expect(runtime.snapshot().notes).toEqual(before.notes);
    close(); await exporting; await waitFor(() => downloads() > count);
    expect(runtime.snapshot().notes[0].html).toBe(before.notes[0].html);
    expect(runtime.snapshot().folders).toEqual(before.folders); expect(secure.get('ssEakB64')).toBe(rootKey);
  });
  it('keeps ordinary notes usable when the native local exporter fails to open', async () => {
    signedIn(); await start(false, { localExport: async () => { throw new Error('nativeExportFailed'); } });
    await runtime.save([note()], ['Personal']); await runtime.sync();
    await expectAsync(runtime.saveEncryptedBackup(undefined, undefined, backupTestCode)).toBeRejectedWithError('nativeExportFailed');
    await runtime.save([{ ...runtime.snapshot().notes[0], title: 'Still editable' }], ['Personal']);
    await runtime.sync(); expect(runtime.snapshot().notes[0].title).toBe('Still editable');
  });
  it('cancels a local export waiting for sync without opening the native writer', async () => {
    signedIn(); const launch = jasmine.createSpy('localExport').and.resolveTo({ saved: true });
    await start(false, { localExport: launch });
    const blocked = new Subject<any>(); let downloads = 0;
    http.post.and.callFake((url: string) => { if (url.endsWith('/download')) { downloads++; return blocked; } return of({}); });
    const active = runtime.sync(); await waitFor(() => downloads === 1);
    const controller = new AbortController(); const exporting = runtime.saveEncryptedBackup(undefined, controller.signal, backupTestCode);
    controller.abort(); await expectAsync(exporting).toBeRejectedWith(jasmine.objectContaining({ name: 'AbortError' }));
    expect(launch).not.toHaveBeenCalled(); blocked.next({ notes: [], folders: [] }); blocked.complete(); await active;
  });
  it('requires a fresh app code for every local export and excludes account credentials', async () => {
    signedIn(); const payloads: any[] = [], decoded: any[] = [];
    await start(false, { backupCrypto: async(op:string,text:string)=>{decoded.push(JSON.parse(text));return fakeBackupCrypto(op,text);}, localExport: async (json: string) => { payloads.push(JSON.parse(json)); return { saved: true }; } });
    await runtime.save([note('Local copy', '<p>First</p><p><br></p><p>Last</p>')], ['Personal']); await runtime.sync();
    await runtime.setAppLock('fresh-app-code');
    const beforeNotes = storage.get('notes'), beforeFolders = storage.get('folders');
    await expectAsync(runtime.saveEncryptedBackup(undefined, undefined, backupTestCode)).toBeRejectedWithError('wrongPassword');
    await expectAsync(runtime.saveEncryptedBackup('wrong', undefined, backupTestCode)).toBeRejectedWithError('wrongPassword');
    expect(payloads.length).toBe(0);
    await runtime.saveEncryptedBackup('fresh-app-code', undefined, backupTestCode);
    expect(payloads[0].format).toBe('stellar-encrypted-local-export');
    expect(JSON.stringify(payloads[0])).not.toContain('Local copy');
    expect(decoded[0].notes[0].html).toBe('<p>First</p><p><br></p><p>Last</p>');
    expect(decoded[0].folders[0].name).toBe('Personal');
    expect(Object.keys(decoded[0]).sort()).toEqual(['exportedAt','folders','format','notes','version']);
    await expectAsync(runtime.saveEncryptedBackup(undefined, undefined, backupTestCode)).toBeRejectedWithError('wrongPassword');
    expect(payloads.length).toBe(1);
    expect(storage.get('notes')).toBe(beforeNotes); expect(storage.get('folders')).toBe(beforeFolders);
    expect(secure.get('ssToken')).toBe('a'.repeat(40));
  });
  it('rate-limits incorrect export app codes without wiping any note data', async () => {
    const launch = jasmine.createSpy('localExport').and.resolveTo({ saved: true });
    await start(false, { localExport: launch }); await runtime.save([note()], ['Personal']); await runtime.setAppLock('export-code');
    const notes = storage.get('notes'), folders = storage.get('folders');
    for (let i=0;i<4;i++) await expectAsync(runtime.saveEncryptedBackup('wrong', undefined, backupTestCode)).toBeRejectedWithError('wrongPassword');
    await expectAsync(runtime.saveEncryptedBackup('wrong', undefined, backupTestCode)).toBeRejectedWithError('localExportLockedOut');
    for (let i=0;i<20;i++) await expectAsync(runtime.saveEncryptedBackup('wrong', undefined, backupTestCode)).toBeRejectedWithError('localExportLockedOut');
    expect(launch).not.toHaveBeenCalled(); expect(storage.get('notes')).toBe(notes); expect(storage.get('folders')).toBe(folders);
    expect(storage.get('failedAttemptsApp')).toBeFalsy();
  });
  it('keeps individually locked notes encrypted inside the encrypted backup', async () => {
    const payloads: any[] = [], decoded:any[]=[];
    await start(false, { backupCrypto:async(op:string,text:string)=>{decoded.push(JSON.parse(text));return fakeBackupCrypto(op,text);},localExport: async (json: string) => payloads.push(JSON.parse(json)) });
    const view = note('Secret title', '<p>Secret body</p>'); await runtime.save([view], []);
    await runtime.protectNote(view.id, 'note-code');
    await runtime.save([{ ...view, locked: true }], []);
    runtime.lockNote(view.id);
    await runtime.saveEncryptedBackup(undefined, undefined, backupTestCode);
    const item = decoded[0].notes[0];
    expect(item.locked).toBeTrue(); expect(item.title).toBeUndefined(); expect(item.html).toBeUndefined();
    expect(new CryptoService().decrypt(item.encrypted.title, 'note-code')).toBe('Secret title');
    expect(new CryptoService().decrypt(item.encrypted.html, 'note-code')).toBe('<p>Secret body</p>');
  });
  it('does not fetch on foreground changes for a guest', async () => {
    let appState: (state: { isActive: boolean }) => void = () => undefined;
    await start(false, { appLifecycle: { addListener: async (_: string, listener: typeof appState) => {
      appState = listener; return { remove() {} };
    } } });
    await runtime.save([note()], ['Local']);
    appState({ isActive: false }); appState({ isActive: true });
    await sleep(20); expect(http.post).not.toHaveBeenCalled();
    expect(runtime.snapshot().notes[0].title).toBe('Private title');
  });
  it('reports the native screen setting and changes it without touching notes or keys', async () => {
    signedIn(); let enabled = false;
    const protection = { applyCurrentSetting: async () => undefined, isEnabled: async () => enabled,
      setEnabled: jasmine.createSpy('setEnabled').and.callFake(async (value: boolean) => { enabled = value; }) };
    await start(false, { screenProtection: protection }); await runtime.sync();
    await runtime.save([note()], ['Personal']); await runtime.sync();
    const before = structuredClone(storage.get('notes')), key = secure.get('ssEakB64');
    expect((await runtime.preferences()).screenshot).toBeFalse();
    expect((await runtime.preferences({ screenshot: true })).screenshot).toBeFalse();
    expect(protection.setEnabled).not.toHaveBeenCalled();
    expect(await runtime.setScreenshotProtection(true)).toEqual({ enabled: true });
    expect((await runtime.preferences()).screenshot).toBeTrue();
    protection.setEnabled.and.rejectWith(new Error('Native save failed'));
    await expectAsync(runtime.setScreenshotProtection(false)).toBeRejected();
    expect((await runtime.preferences()).screenshot).toBeTrue();
    expect(storage.get('notes')).toEqual(before); expect(secure.get('ssEakB64')).toBe(key);
  });
  it('does not expose a cached account when its session is missing', async () => {
    secure.set('ssUser', JSON.stringify({ id: '123', email: 'stale@example.invalid', auth_version: 1 }));
    await start();
    expect(runtime.snapshot().loggedIn).toBeFalse();
    expect(runtime.snapshot().user).toBeNull();
  });
  it('keeps the active account available to settings', async () => {
    signedIn();
    await start();
    expect(runtime.snapshot().loggedIn).toBeTrue();
    expect(runtime.snapshot().user.email).toBe('runtime@example.invalid');
  });
  it('keeps V1 note data and keys unchanged by an unverified biometric preference', async () => {
    signedIn();
    await start();
    await runtime.save([note()], ['Personal']);
    const beforeNotes = storage.get('notes'), beforeFolders = storage.get('folders');
    const beforeKey = secure.get('ssEakB64');
    expect((await runtime.preferences({ biometric: true })).biometric).toBeFalse();
    await expectAsync(runtime.setBiometricLock(true)).toBeRejectedWithError('biometricUnavailable');
    expect(storage.get('notes')).toBe(beforeNotes);
    expect(storage.get('folders')).toBe(beforeFolders);
    expect(secure.get('ssEakB64')).toBe(beforeKey);
    expect(runtime.snapshot().loggedIn).toBeTrue();
    expect(runtime.snapshot().appLocked).toBeFalse();
  });
  async function legacyMigrationAccount() {
    signedIn();
    const { header } = await createVault('old-runtime-password');
    const bundle = exportServerBundleFromHeader(header);
    const { eakB64 } = await extractPlainEAK('old-runtime-password', bundle);
    secure.set('ssEakB64', eakB64);
    secure.set('ssUser', JSON.stringify({ id: '123', email: 'runtime@example.invalid', auth_version: 1,
      crypto_version: bundle.crypto_version, kdf_params: bundle.kdf_params,
      kdf_salt_b64: bundle.kdf_salt, eak_b64: bundle.eak }));
    await start();
    return eakB64;
  }
  async function migrationEnvelope() {
    const user = JSON.parse(secure.get('ssUser')!);
    return { crypto_version: user.crypto_version, kdf_params: user.kdf_params, kdf_salt: user.kdf_salt_b64, eak: user.eak_b64 };
  }
  const retainedNotes = () => JSON.parse(storage.get('notes')).map(({ sync_pending, ...note }: any) => note);
  it('migrates the identity session without changing note content, folders or their encryption key', async () => {
    const originalKey = await legacyMigrationAccount();
    await runtime.save([note()], ['Personal']); await runtime.sync();
    const savedNotes = retainedNotes(), savedFolders = storage.get('folders');
    const rootKey = Uint8Array.from(atob(originalKey), character => character.charCodeAt(0));
    const envelope = await migrationEnvelope();
    spyOn(IdentityAuthService.prototype, 'enroll').and.callFake(async (_password, confirm, verify) => {
      await verify(envelope);
      expect(await confirm()).toBe('12345678');
      return { accountId: '123', email: 'runtime@example.invalid', token: '2|' + 'b'.repeat(40),
        expiresAt: new Date(Date.now() + 60000).toISOString(), keyEnvelope: btoa('e'.repeat(60)), rootKey };
    });
    spyOn(IdentityAuthService.prototype, 'generateRecoveryCode').and.resolveTo('SYNTHETIC-RECOVERY');
    const result = await runtime.upgradeIdentity('old-runtime-password', 'new-runtime-password', async () => '12345678');
    expect(result.recoveryCode).toBe('SYNTHETIC-RECOVERY');
    expect(secure.get('ssEakB64')).toBe(originalKey);
    expect(secure.get('ssAuthVersion')).toBe('2');
    expect(retainedNotes()).toEqual(savedNotes); expect(storage.get('folders')).toBe(savedFolders);
    expect(rootKey.every(byte => byte === 0)).toBeTrue();
  });
  it('uses the authoritative envelope when an old session has no cached KDF metadata', async () => {
    const originalKey = await legacyMigrationAccount(), envelope = await migrationEnvelope();
    await runtime.save([note()], ['Personal']); await runtime.sync();
    const savedNotes = retainedNotes(), savedFolders = storage.get('folders');
    const oldUser = JSON.parse(secure.get('ssUser')!);
    delete oldUser.kdf_params; delete oldUser.kdf_salt_b64; delete oldUser.eak_b64;
    secure.set('ssUser', JSON.stringify(oldUser)); await start();
    spyOn(IdentityAuthService.prototype, 'enroll').and.callFake(async (_password, confirm, verify) => {
      await verify(envelope); expect(await confirm()).toBe('12345678'); throw new Error('migrationCancelled');
    });
    await expectAsync(runtime.upgradeIdentity('old-runtime-password', 'new-runtime-password', async () => '12345678')).toBeRejectedWithError('migrationCancelled');
    expect(secure.get('ssEakB64')).toBe(originalKey); expect(retainedNotes()).toEqual(savedNotes); expect(storage.get('folders')).toBe(savedFolders);
  });
  for (const kind of ['wrong-password', 'different-key', 'missing-envelope']) {
    it('stops upgrade without modifying data for ' + kind, async () => {
      const originalKey = await legacyMigrationAccount();
      const envelope = kind === 'different-key' ? exportServerBundleFromHeader((await createVault('old-runtime-password')).header) : await migrationEnvelope();
      await runtime.save([note()], ['Personal']); await runtime.sync(); const savedNotes = retainedNotes();
      const confirm = jasmine.createSpy('confirm').and.resolveTo('12345678');
      spyOn(IdentityAuthService.prototype, 'enroll').and.callFake(async (_password, _confirm, verify) => {
        await verify(kind === 'missing-envelope' ? {} as any : envelope);
        throw new Error('verification should have stopped enrollment');
      });
      await expectAsync(runtime.upgradeIdentity(kind === 'wrong-password' ? 'wrong-password' : 'old-runtime-password', 'new-runtime-password', confirm))
        .toBeRejectedWithError(kind === 'wrong-password' ? 'wrongPassword' : 'identityLegacyKeyUnavailable');
      expect(confirm).not.toHaveBeenCalled(); expect(secure.get('ssToken')).toBe('a'.repeat(40)); expect(secure.get('ssAuthVersion')).toBe('1');
      expect(secure.get('ssEakB64')).toBe(originalKey); expect(retainedNotes()).toEqual(savedNotes);
    });
  }
  it('accepts an eight-character upgrade password and rejects seven before enrollment', async () => {
    const originalKey=await legacyMigrationAccount(),envelope=await migrationEnvelope();
    await runtime.save([note()], ['Personal']);await runtime.sync();const savedNotes=retainedNotes();
    const enroll=spyOn(IdentityAuthService.prototype,'enroll').and.callFake(async (_password,confirm,verify)=>{
      await verify(envelope);expect(await confirm()).toBe('12345678');throw Error('migrationCancelled');
    });
    await expectAsync(runtime.upgradeIdentity('old-runtime-password','Short7!',async()=>'12345678')).toBeRejected();expect(enroll).not.toHaveBeenCalled();
    await expectAsync(runtime.upgradeIdentity('old-runtime-password','Fresh8!x',async()=>'12345678')).toBeRejectedWithError('migrationCancelled');
    expect(enroll).toHaveBeenCalledTimes(1);expect(enroll.calls.mostRecent().args[0]).toBe('Fresh8!x');
    expect(secure.get('ssEakB64')).toBe(originalKey);expect(retainedNotes()).toEqual(savedNotes);
  });
  it('cancelling migration preserves the legacy session and original notes', async () => {
    const originalKey = await legacyMigrationAccount();
    await runtime.save([note()], []); await runtime.sync();
    const savedNotes = retainedNotes();
    spyOn(IdentityAuthService.prototype, 'enroll').and.rejectWith(new Error('migrationCancelled'));
    await expectAsync(runtime.upgradeIdentity('old-runtime-password', 'new-runtime-password', async () => '')).toBeRejected();
    expect(secure.get('ssToken')).toBe('a'.repeat(40)); expect(secure.get('ssAuthVersion')).toBe('1');
    expect(secure.get('ssEakB64')).toBe(originalKey); expect(retainedNotes()).toEqual(savedNotes);
  });
  it('an offline migration cannot discard or bypass pending local edits', async () => {
    await legacyMigrationAccount();
    spyOnProperty(navigator, 'onLine', 'get').and.returnValue(false);
    await runtime.save([note()], []);
    const enroll = spyOn(IdentityAuthService.prototype, 'enroll');
    await expectAsync(runtime.upgradeIdentity('old-runtime-password', 'new-runtime-password', async () => '12345678')).toBeRejected();
    expect(enroll).not.toHaveBeenCalled(); expect(runtime.snapshot().notes[0].title).toBe('Private title');
    expect(secure.get('ssAuthVersion')).toBe('1');
  });
  it('repairs cached encrypted folder labels when known notes are omitted from download', async () => {
    signedIn();
    const keys = new CryptoKeyService(); await keys.importEAK(root);
    const folderId = crypto.randomUUID();
    const cipher = packCipherBlob(await keys.encryptText('Privat mappe', folderId + '#folder-name'));
    const id = note().id;
    remote.set(id, { id, title: packCipherBlob(await keys.encryptText('Cached title', id + '#title')), text: packCipherBlob(await keys.encryptText('<p>Cached content</p>', id)), folder_id: folderId, folder: cipher, last_modified: 17 });
    remoteFolders = [{ id: folderId, name: cipher, last_modified: 17 }];
    await disk.set('notes', JSON.stringify([{ id, title: 'Cached title', text: '<p>Cached content</p>', folder_id: folderId, folder: cipher, last_modified: 17, base_version: 17 }]));
    await disk.set('folders', JSON.stringify(remoteFolders));
    await start(); await runtime.sync();
    expect(runtime.snapshot().notes[0].folder).toBe('Privat mappe');
    expect(runtime.snapshot().folders).toEqual(['Privat mappe']);
    expect(runtime.snapshot().notes[0].html).toBe('<p>Cached content</p>');
    const downloads = http.post.calls.allArgs().filter((args: any[]) => args[0].endsWith('/download'));
    expect(downloads[0][1].known_notes[id]).toBe(17);
    expect(http.post.calls.allArgs().some((args: any[]) => args[0].endsWith('/upload'))).toBeFalse();
    expect(JSON.parse(storage.get('notes'))[0].folder).toBe('Privat mappe');
  });
  it('persists real guest notes without making account or sync requests', async () => {
    await start(); await runtime.save([note()], ['Personal']);
    expect(JSON.parse(storage.get('notes'))[0].title).toBe('Private title');
    expect(runtime.snapshot().notes.length).toBe(1);
    expect(http.post).not.toHaveBeenCalled();
    runtime.dispose(); await start();
    expect(runtime.snapshot().notes[0].html).toBe('<p>Private content</p>');
  });
  it('finishes login after durable local writes while a network download is still pending', async () => {
    await start(); await runtime.save([note()], []);
    const download = new Subject<any>();
    http.post.and.callFake((url: string) => {
      if (url.endsWith('/download')) return download;
      if (url.endsWith('/upload')) return of({ note_ack_v1: true });
      throw new Error('Unexpected login sync request');
    });
    const rootKey = Uint8Array.from(atob(root), value => value.charCodeAt(0));
    const session = { accountId: '123', email: 'runtime@example.invalid', token: '2|' + 'b'.repeat(40),
      expiresAt: new Date(Date.now() + 60000).toISOString(), keyEnvelope: btoa('e'.repeat(60)), rootKey };
    spyOn(AuthService.prototype, 'signIn').and.resolveTo({ identity: session,
      response: { response_code: 200, token: session.token, user: { id: '123', email: session.email, auth_version: 2 } } });
    try {
      const completed = await Promise.race([runtime.signIn(session.email, 'synthetic-password').then(() => true), sleep(1000).then(() => false)]);
      expect(completed).toBeTrue();
      expect(runtime.snapshot().syncing).toBeTrue();
      expect(secure.get('ssAuthVersion')).toBe('2');
      expect(JSON.parse(storage.get('notes'))[0].title).toBe('Private title');
      expect(runtime.snapshot().loggedIn).toBeTrue();
    } finally { download.next({ notes: [], folders: [] }); download.complete(); }
  });
  it('never replays a recovery code on ordinary or repeated same-account login', async () => {
    await start(); await runtime.save([note('Retained local note')], []);
    spyOnProperty(IdentityAuthService.prototype, 'pendingRecoveryCode', 'get').and.returnValue('STALE-SYNTHETIC-RECOVERY');
    const clear = spyOn(IdentityAuthService.prototype, 'clearRecoveryCode').and.callThrough();
    spyOn(AuthService.prototype, 'signIn').and.callFake(async () => loginResult('123', 'runtime@example.invalid'));
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await runtime.signIn('runtime@example.invalid', 'synthetic-password')).recoveryCode).toBeNull();
      await runtime.sync();
      expect(runtime.snapshot().notes.some((n:any) => n.title === 'Retained local note')).toBeTrue();
    }
    expect(clear).toHaveBeenCalledTimes(2);
  });
  it('returns a newly registered recovery code once and clears the service copy', async () => {
    await start();
    spyOnProperty(IdentityAuthService.prototype, 'pendingRecoveryCode', 'get').and.returnValue('NEW-SYNTHETIC-RECOVERY');
    const clear = spyOn(IdentityAuthService.prototype, 'clearRecoveryCode').and.callThrough();
    spyOn(AuthService.prototype, 'createProtectedAccount').and.callFake(async () => loginResult('123', 'runtime@example.invalid') as any);
    expect((await runtime.register('runtime@example.invalid', 'synthetic-password')).recoveryCode).toBe('NEW-SYNTHETIC-RECOVERY');
    expect(clear).toHaveBeenCalledTimes(1);
  });
  for (const oldMissingFlag of [false, true]) {
    it('syncs notes created during session expiry after restart and reauthentication; old flag=' + oldMissingFlag, async () => {
      signedIn();
      secure.set('ssAuthVersion', '2');
      secure.set('ssIdentitySession', JSON.stringify({tokenId:'expired',expiresAt:'2000-01-01T00:00:00Z'}));
      await start();
      await runtime.save([note('Created while session expired', '<p>First</p><p><br></p><p>Last</p>')], []);
      expect(runtime.snapshot().loggedIn).toBeFalse();
      expect(JSON.parse(storage.get('notes'))[0].sync_pending).toBeTrue();
      expect(http.post).not.toHaveBeenCalled();
      if (oldMissingFlag) {
        const saved = JSON.parse(storage.get('notes')); saved[0].sync_pending = false;
        storage.set('notes', JSON.stringify(saved));
      }
      runtime.dispose(); await start();
      spyOn(AuthService.prototype, 'signIn').and.callFake(async () => loginResult('123', 'runtime@example.invalid'));
      await runtime.signIn('runtime@example.invalid', 'synthetic-password'); await runtime.sync();
      expect(remote.has(note().id)).toBeTrue();
      expect(runtime.snapshot().notes[0].html).toBe('<p>First</p><p><br></p><p>Last</p>');
      expect(remote.get(note().id).deleted).toBeFalse();
      expect(runtime.snapshot().failure).toBe('');
    });
  }
  it('downloads existing server notes immediately after login while keeping local notes', async () => {
    await start(); await runtime.save([note('Retained local note')], []);
    const keys=new CryptoKeyService();await keys.importEAK(root);
    const id='e4212d3c-5a6b-47c8-9d01-23456789abcd';
    remote.set(id,{id,title:packCipherBlob(await keys.encryptText('Existing cloud note',id+'#title')),
      text:packCipherBlob(await keys.encryptText('<p>Cloud content</p>',id)),last_modified:Date.now(),protected:false,deleted:false});
    spyOn(AuthService.prototype,'signIn').and.resolveTo(loginResult('123','runtime@example.invalid'));
    await runtime.signIn('runtime@example.invalid','synthetic-password');
    expect(runtime.snapshot().syncing).toBeTrue();
    await runtime.sync();
    expect(runtime.snapshot().notes.map((n:any)=>n.title)).toContain('Existing cloud note');
    expect(runtime.snapshot().notes.map((n:any)=>n.title)).toContain('Retained local note');
    expect(http.post.calls.allArgs().some((args:any[])=>args[0].endsWith('/download'))).toBeTrue();
    expect(remote.get(id).deleted).toBeFalse();
  });
  it('keeps offline uploads durable across runtime recreation', async () => {
    spyOnProperty(navigator, 'onLine', 'get').and.returnValue(false);
    signedIn(); await start(); await runtime.save([note()], []);
    expect(storage.get('notes.sync.outbox.v1').length).toBe(1);
    expect(http.post).not.toHaveBeenCalled();
    runtime.dispose(); await start();
    expect(storage.get('notes.sync.outbox.v1').length).toBe(1);
    expect(runtime.snapshot().notes[0].title).toBe('Private title');
  });
  it('uses the existing encrypted upload format and only clears acknowledged work', async () => {
    signedIn(); await start(); await runtime.save([note()], []); await runtime.sync();
    const call = http.post.calls.allArgs().find((args: any[]) => args[0].endsWith('/upload'));
    expect(call).toBeDefined();
    const uploaded = call[1].notes[0];
    expect(JSON.stringify(uploaded)).not.toContain('Private content');
    expect(JSON.stringify(uploaded)).not.toContain('Private title');
    const crypto = new CryptoKeyService(); await crypto.importEAK(root);
    expect(await crypto.decryptText(unpackCipherBlob(uploaded.text), uploaded.id)).toBe('<p>Private content</p>');
    expect(storage.get('notes.sync.outbox.v1').length).toBe(0);
  });
  it('preserves notes and folders absent from a stale view unless explicitly deleted', async () => {
    await start(); const first = note();
    const second = { ...note('Second'), id: crypto.randomUUID() };
    await runtime.save([first, second], ['First', 'Second']);
    await runtime.save([first], ['First']);
    expect(runtime.snapshot().notes.length).toBe(2);
    expect(runtime.snapshot().folders).toContain('Second');
    await runtime.save([first], ['First'], [second.id], ['Second']);
    expect(runtime.snapshot().notes.length).toBe(1);
    expect(runtime.snapshot().folders).not.toContain('Second');
  });
  it('does not replace another note with an unchanged stale editor snapshot', async () => {
    await start(); const first = note();
    const second = { ...note('Second'), id: crypto.randomUUID() };
    await runtime.save([first, second], []);
    await runtime.save([first, { ...second, title: 'Latest remote content' }], []);
    await runtime.save([{ ...first, title: 'My edit' }, second], [], [], [], [first.id]);
    expect(runtime.snapshot().notes.find((item: any) => item.id === second.id).title).toBe('Latest remote content');
  });
  it('advances an acknowledged edit version while keeping the editor open', async () => {
    signedIn(); await start(); const view = note();
    runtime.setEditing(view.id);
    await runtime.save([view], []); await runtime.sync();
    const saved = runtime.snapshot().notes[0];
    expect(saved.baseVersion).toBeGreaterThan(0);
    expect(saved.acknowledgedVersion).toBe(saved.baseVersion);
    runtime.dispose(); await start();
    expect(runtime.snapshot().notes[0].baseVersion).toBe(saved.baseVersion);
  });
  it('edits successfully after reload with the real known-notes and causal-version rules', async () => {
    signedIn(); await start(); await runtime.save([note()], []); await runtime.sync();
    runtime.dispose(); await start();
    const view = runtime.snapshot().notes[0];
    await runtime.save([{ ...view, title: 'After reload' }], []); await runtime.sync();
    expect(runtime.snapshot().conflicts).toEqual([]);
    expect(storage.get('notes.sync.outbox.v1')).toEqual([]);
    const crypto = new CryptoKeyService(); await crypto.importEAK(root);
    expect(await crypto.decryptText(unpackCipherBlob(remote.get(view.id).title), view.id + '#title')).toBe('After reload');
  });
  it('follows a notification received during a download with another download', async () => {
    signedIn(); await start(); await runtime.sync();
    const blocked = new Subject<any>(); let downloads = 0;
    http.post.and.callFake((url: string) => {
      if (url.endsWith('/download') && ++downloads === 1) return blocked;
      return of({ notes: [], folders: [] });
    });
    const first = runtime.sync();
    await waitFor(() => downloads === 1);
    window.dispatchEvent(new Event('stellar:notes-changed'));
    blocked.next({ notes: [], folders: [] }); blocked.complete(); await first;
    await waitFor(() => downloads === 2);
    expect(downloads).toBe(2);
  });

  it('accepts remote updates again when an unpersisted edit is cancelled', async () => {
    signedIn(); await start(); await runtime.save([note()], []); await runtime.sync();
    const view = runtime.snapshot().notes[0];
    const keys = new CryptoKeyService(); await keys.importEAK(root);
    remote.set(view.id, { ...remote.get(view.id), text: packCipherBlob(await keys.encryptText('<p>From desktop</p>', view.id)), last_modified: Date.now() + 1000 });
    runtime.markDirty(view.id); await runtime.sync();
    expect(runtime.snapshot().notes[0].html).toBe(view.html);
    runtime.markDirty(view.id, false); await runtime.sync();
    expect(runtime.snapshot().notes[0].html).toBe('<p>From desktop</p>');
  });

  it('recovers an unqueued edit after a failed outbox write and restart', async () => {
    const online = spyOnProperty(navigator, 'onLine', 'get').and.returnValue(false);
    signedIn(); await start(); const view = note();
    const set = disk.set;
    disk.set = async (key: string, value: any) => { if (key === 'notes.sync.outbox.v1') throw new Error('disk full'); return set(key, value); };
    await expectAsync(runtime.save([view], [], [], [], [view.id])).toBeRejected();
    disk.set = set;
    runtime.dispose(); await start(); online.and.returnValue(true); await runtime.sync();
    expect(remote.size).toBe(1);
    expect(runtime.snapshot().notes[0].title).toBe(view.title);
    expect(storage.get('notes.sync.outbox.v1')).toEqual([]);
  });
  it('downloads recoverable trash on a clean device and restores its contents', async () => {
    signedIn(); await start(); const view = { ...note(), deleted: true, deletedAt: new Date().toISOString() };
    await runtime.save([view], []); await runtime.sync();
    runtime.dispose(); storage.clear(); localStorage.removeItem('notes'); localStorage.removeItem('folders');
    await start(); await runtime.sync();
    expect(runtime.snapshot().notes[0].deleted).toBeTrue();
    expect(runtime.snapshot().notes[0].html).toBe(view.html);
    expect(Number(runtime.snapshot().notes[0].deletedAt)).toBeGreaterThan(0);
    const [restoredId] = await runtime.restoreNotes([view.id]);
    expect(restoredId).not.toBe(view.id);
    await runtime.sync(); await runtime.sync();
    expect(remote.get(view.id).deleted).toBeTrue();
    expect(remote.get(restoredId).deleted).toBeFalse();
    expect(runtime.snapshot().notes.find((n: any) => n.id === restoredId).html).toBe(view.html);
    expect(runtime.snapshot().notes.some((n: any) => n.id === view.id)).toBeFalse();
  });
  it('keeps both durable copies across restart while the restore upload fails', async () => {
    signedIn(); await start();
    await runtime.save([{ ...note('Restore', '<p><br></p><p>Keep  æøå</p><p><br></p>'), deleted: true }], []); await runtime.sync();
    const id = runtime.snapshot().notes[0].id, original = remote.get(id);
    const post = http.post;
    http.post = (url: string, body: any, options: any) => url.endsWith('/upload') ? throwError(() => ({ status: 503 })) : post(url, body, options);
    const [restoredId] = await runtime.restoreNotes([id]);
    await runtime.sync();
    expect(remote.get(id).text).toBe(original.text);
    expect(JSON.parse(storage.get('notes')).some((n: any) => n.id === id && n.text)).toBeTrue();
    runtime.dispose(); await start();
    expect(runtime.snapshot().notes.map((n: any) => n.id)).toEqual([restoredId]);
    http.post = post;
    await disk.set('notes.sync.outbox.v1', storage.get('notes.sync.outbox.v1').map((op: any) => ({ ...op, nextAt: 0 })));
    await runtime.sync(); await runtime.sync();
    expect(remote.get(restoredId).deleted).toBeFalse();
    expect(remote.get(id).text).toBe('');
    expect(runtime.snapshot().notes[0].html).toBe('<p><br></p><p>Keep  æøå</p><p><br></p>');
    expect(storage.get('notes.sync.outbox.v1')).toEqual([]);
  });
  it('does not finalize the original when the published copy differs despite an upload acknowledgment', async () => {
    signedIn(); await start();
    await runtime.save([{ ...note(), deleted: true }], []); await runtime.sync();
    const originalId = runtime.snapshot().notes[0].id, originalCipher = remote.get(originalId).text;
    const [copy] = await runtime.restoreNotes([originalId]);
    const crypto = new CryptoKeyService(); await crypto.importEAK(root);
    const different = packCipherBlob(await crypto.encryptText('<p>Other content</p>', copy));
    const post = http.post;
    http.post = (url: string, body: any, options: any) => {
      const response = post(url, body, options);
      if (url.endsWith('/upload') && body.notes.some((n: any) => n.id === copy)) remote.get(copy).text = different;
      return response;
    };
    await runtime.sync();
    expect(remote.get(originalId).text).toBe(originalCipher);
    expect(JSON.parse(storage.get('notes')).some((n: any) => n.id === originalId && n.text)).toBeTrue();
  });
  it('does not clear newer trash written between verification and source retirement', async () => {
    signedIn(); await start(); await runtime.save([{ ...note(), deleted: true }], []); await runtime.sync();
    const id = runtime.snapshot().notes[0].id;
    const crypto = new CryptoKeyService(); await crypto.importEAK(root);
    const otherContent = packCipherBlob(await crypto.encryptText('<p>Concurrent trash content</p>', id));
    const post = http.post;
    http.post = (url: string, body: any, options: any) => {
      if (url.endsWith('/upload') && body.notes.some((n: any) => n.id === id && n.deleted && n.text === '')) {
        const original = remote.get(id); remote.set(id, { ...original, text: otherContent, last_modified: original.last_modified + 10 });
      }
      return post(url, body, options);
    };
    const [copy] = await runtime.restoreNotes([id]); await runtime.sync(); await runtime.sync();
    expect(remote.get(id).text).toBe(otherContent);
    expect(runtime.snapshot().notes.find((n: any) => n.id === copy).html).toBe(note().html);
    const retirement = storage.get('notes.sync.outbox.v1').find((op: any) => op.payload.notes.some((n: any) => n.id === id && n.text === ''));
    expect(retirement.conflict).toBeTrue();
  });
  it('restores a locked note without its note password and keeps its inner ciphertext unchanged', async () => {
    signedIn(); await start(); await runtime.save([note()], []);
    const id = runtime.snapshot().notes[0].id;
    await runtime.protectNote(id, 'restore-note-code');
    await runtime.save([{ ...runtime.snapshot().notes[0], locked: true }], []);
    await runtime.save([{ ...runtime.snapshot().notes[0], deleted: true }], []); await runtime.sync();
    const encrypted = JSON.parse(storage.get('notes')).find((n: any) => n.id === id);
    runtime.dispose(); await start();
    expect(runtime.snapshot().notes[0].unlocked).toBeFalse();
    const [copy] = await runtime.restoreNotes([id]);
    const raw = JSON.parse(storage.get('notes')).find((n: any) => n.id === copy);
    expect(raw.text).toBe(encrypted.text); expect(raw.title).toBe(encrypted.title);
    await runtime.sync(); await runtime.sync();
    await runtime.unlockNote(copy, 'restore-note-code');
    expect(runtime.snapshot().notes.find((n: any) => n.id === copy).html).toBe(note().html);
  });
  it('restores a batch without duplicate copies and strips local recovery links from the wire', async () => {
    signedIn(); await start(); const first = note(), second = { ...note('Second'), id: 'second-note-restore-uuid' };
    await runtime.save([{ ...first, deleted: true },{ ...second, deleted: true }], []); await runtime.sync();
    const ids = await runtime.restoreNotes([first.id, first.id, second.id]);
    const again = await runtime.restoreNotes([first.id, second.id]);
    expect(again).toEqual(ids); expect(ids.length).toBe(2);
    await runtime.sync(); await runtime.sync();
    expect(runtime.snapshot().notes.filter((n: any) => !n.deleted).length).toBe(2);
    expect([...remote.values()].some((n: any) => n.restore_sources)).toBeFalse();
  });
  it('removes a permanent tombstone while retaining recoverable encrypted trash', async () => {
    signedIn(); await start();
    await runtime.save([{ ...note(), deleted: true, deletedAt: new Date().toISOString() }], []); await runtime.sync();
    const id = runtime.snapshot().notes[0].id;
    remote.set(id, { id, text: '', title: '', deleted: true, last_modified: Date.now() });
    await runtime.sync();
    expect(runtime.snapshot().notes).toEqual([]);
  });
  it('keeps local and server versions when resolving a parked conflict', async () => {
    signedIn(); await start(); await runtime.save([note()], []); await runtime.sync();
    const original = runtime.snapshot().notes[0];
    const online = spyOnProperty(navigator, 'onLine', 'get').and.returnValue(false);
    await runtime.save([{ ...original, title: 'Local conflicting edit' }], []);
    const queued = storage.get('notes.sync.outbox.v1'); queued[0].conflict = true;
    await disk.set('notes.sync.outbox.v1', queued);
    online.and.returnValue(true); await runtime.sync();
    expect(runtime.snapshot().conflicts).toContain(original.id);
    await runtime.resolveConflicts();
    const result = runtime.snapshot();
    expect(result.conflicts).toEqual([]);
    expect(result.notes.length).toBe(2);
    expect(result.notes.find((item: any) => item.id === original.id).title).toBe('Private title');
    expect(result.notes.some((item: any) => item.id !== original.id && item.title === 'Local conflicting edit')).toBeTrue();
  });
  it('preserves both decrypted drafts after a real stale-upload rejection and restart', async () => {
    signedIn(); await start(); await runtime.save([note()], []); await runtime.sync();
    const original = runtime.snapshot().notes[0];
    const keys = new CryptoKeyService(); await keys.importEAK(root);
    const server = { ...remote.get(original.id),
      title: packCipherBlob(await keys.encryptText('Desktop draft', original.id + '#title')),
      text: packCipherBlob(await keys.encryptText('<p>Desktop content</p>', original.id)),
      last_modified: original.baseVersion + 500, edit_session: 'desktop-other-session-111' };
    remote.set(original.id, server);
    await runtime.save([{ ...original, title: 'Mobile draft', html: '<p>Mobile content</p>' }], []);
    await runtime.sync();
    expect(runtime.snapshot().conflicts).toContain(original.id);
    expect(remote.get(original.id).text).toBe(server.text);
    await runtime.resolveConflicts();
    expect(runtime.snapshot().conflicts).toEqual([]);
    const result = runtime.snapshot().notes;
    expect(result.length).toBe(2);
    expect(result.find((item: any) => item.id === original.id).title).toBe('Desktop draft');
    const copy = result.find((item: any) => item.id !== original.id);
    expect(copy.title).toBe('Mobile draft');
    expect(copy.html).toContain('Mobile content');
    expect(await keys.decryptText(unpackCipherBlob(remote.get(copy.id).text), copy.id)).toBe('<p>Mobile content</p>');
    runtime.dispose(); await start();
    expect(runtime.snapshot().notes.map((item: any) => item.title).sort()).toEqual(['Desktop draft', 'Mobile draft']);
  });
  for (const restart of [false, true]) it('reuses the preserved draft when conflict resolution is retried after an outbox write failure; restart=' + restart, async () => {
    signedIn(); await start(); await runtime.save([note()], []); await runtime.sync();
    const original = runtime.snapshot().notes[0];
    const keys = new CryptoKeyService(); await keys.importEAK(root);
    remote.set(original.id, { ...remote.get(original.id),
      title: packCipherBlob(await keys.encryptText('Desktop draft', original.id + '#title')),
      text: packCipherBlob(await keys.encryptText('<p>Desktop content</p>', original.id)),
      last_modified: original.baseVersion + 500, edit_session: 'desktop-other-session-111' });
    await runtime.save([{ ...original, title: 'Mobile draft', html: '<p>Mobile content</p>' }], []);
    await runtime.sync();
    expect(runtime.snapshot().conflicts).toContain(original.id);
    const write = disk.set;
    let failOnce = true;
    disk.set = async (key: string, value: any) => {
      if (key === 'notes.sync.outbox.v1' && failOnce) { failOnce = false; throw Error('Synthetic interrupted outbox write'); }
      return write(key, value);
    };
    await expectAsync(runtime.resolveConflicts()).toBeRejected();
    const saved = JSON.parse(storage.get('notes'));
    const preservedId = saved.find((item: any) => item.id !== original.id).id;
    if (restart) { runtime.dispose(); await start(); }
    await runtime.resolveConflicts();
    for (let retry = 0; retry < 3; retry++) { await runtime.sync(); await runtime.resolveConflicts(); }
    const result = runtime.snapshot().notes;
    expect(result.length).toBe(2);
    expect(result.filter((item: any) => item.title === 'Mobile draft').map((item: any) => item.id)).toEqual([preservedId]);
    expect(result.find((item: any) => item.id === original.id).title).toBe('Desktop draft');
    expect(remote.size).toBe(2);
  });
  it('does not re-conflict on delayed uploads already included in the preserved latest draft', async () => {
    signedIn(); await start(); await runtime.save([note()], []); await runtime.sync();
    const original = runtime.snapshot().notes[0];
    const keys = new CryptoKeyService(); await keys.importEAK(root);
    remote.set(original.id, { ...remote.get(original.id),
      title: packCipherBlob(await keys.encryptText('Desktop draft', original.id + '#title')),
      text: packCipherBlob(await keys.encryptText('<p>Desktop content</p>', original.id)),
      last_modified: original.baseVersion + 500, edit_session: 'desktop-other-session-111' });
    await runtime.save([{ ...original, title: 'First mobile draft' }], []); await runtime.sync();
    expect(runtime.snapshot().conflicts).toContain(original.id);
    const online = spyOnProperty(navigator, 'onLine', 'get').and.returnValue(false);
    await runtime.save([{ ...runtime.snapshot().notes[0], title: 'Latest mobile draft', html: '<p>Latest mobile content</p>' }], []);
    const queued = storage.get('notes.sync.outbox.v1');
    const delayed = queued.find((op: any) => !op.conflict && op.payload.notes.some((n: any) => n.id === original.id));
    expect(delayed).toBeDefined();
    delayed.nextAt = Date.now() + 300000;
    await disk.set('notes.sync.outbox.v1', queued);
    online.and.returnValue(true);
    await runtime.resolveConflicts();
    const remaining = storage.get('notes.sync.outbox.v1') || [];
    expect(remaining.some((op: any) => op.payload.notes.some((n: any) => n.id === original.id))).toBeFalse();
    for (const op of remaining) op.nextAt = 0;
    await disk.set('notes.sync.outbox.v1', remaining);
    await runtime.sync();
    expect(runtime.snapshot().conflicts).toEqual([]);
    await runtime.resolveConflicts();
    expect(runtime.snapshot().notes.length).toBe(2);
    expect(runtime.snapshot().notes.filter((n: any) => n.title === 'Latest mobile draft').length).toBe(1);
    expect(runtime.snapshot().notes.filter((n: any) => n.title === 'Desktop draft').length).toBe(1);
    expect(remote.size).toBe(2);
  });
  for (const differentFavorite of [false, true]) it('compares the decrypted draft and flags before preserving a newer server version; favorite differs=' + differentFavorite, async () => {
    signedIn(); await start(); await runtime.save([note()], []); await runtime.sync();
    const original = runtime.snapshot().notes[0];
    const online = spyOnProperty(navigator, 'onLine', 'get').and.returnValue(false);
    await runtime.save([{ ...original, title: 'Same saved draft', html: '<p>Same content</p>' }], []);
    const queued = storage.get('notes.sync.outbox.v1');
    const submitted = queued.flatMap((op: any) => op.payload.notes).find((n: any) => n.id === original.id);
    remote.set(original.id, { ...submitted, favorite: differentFavorite, last_modified: submitted.last_modified + 500, edit_session: 'desktop-other-session-111' });
    online.and.returnValue(true); await runtime.sync();
    expect(runtime.snapshot().conflicts).toContain(original.id);
    await runtime.resolveConflicts();
    expect(runtime.snapshot().notes.length).toBe(differentFavorite ? 2 : 1);
    expect(runtime.snapshot().notes.find((n: any) => n.id === original.id).title).toBe('Same saved draft');
    expect(remote.size).toBe(differentFavorite ? 2 : 1);
    if (differentFavorite) expect(runtime.snapshot().notes.map((n: any) => n.star).sort()).toEqual([false,true]);
  });
  it('keeps independently edited preserved copies instead of replacing their content on retry', async () => {
    signedIn(); await start(); await runtime.save([note()], []); await runtime.sync();
    const original = runtime.snapshot().notes[0];
    const keys = new CryptoKeyService(); await keys.importEAK(root);
    remote.set(original.id, { ...remote.get(original.id), title: packCipherBlob(await keys.encryptText('Desktop draft', original.id + '#title')),
      last_modified: original.baseVersion + 500, edit_session: 'desktop-other-session-111' });
    await runtime.save([{ ...original, title: 'Mobile draft' }], []); await runtime.sync();
    const write = disk.set; let failOnce = true;
    disk.set = async (key: string, value: any) => {
      if (key === 'notes.sync.outbox.v1' && failOnce) { failOnce = false; throw Error('Synthetic interrupted outbox write'); }
      return write(key, value);
    };
    await expectAsync(runtime.resolveConflicts()).toBeRejected();
    const saved = JSON.parse(storage.get('notes'));
    const copy = saved.find((n: any) => n.id !== original.id);
    copy.title = 'Separately edited copy';
    await disk.set('notes', JSON.stringify(saved)); runtime.dispose(); await start();
    await runtime.resolveConflicts();
    expect(runtime.snapshot().notes.map((n: any) => n.title).sort()).toEqual(['Desktop draft','Mobile draft','Separately edited copy']);
    expect(runtime.snapshot().notes.find((n: any) => n.id === copy.id).title).toBe('Separately edited copy');
  });
  it('retains the queue if its claimed newer draft version fails authentication', async () => {
    signedIn(); await start(); await runtime.save([note()], []); await runtime.sync();
    const original = runtime.snapshot().notes[0];
    await runtime.save([{ ...original, title: 'Mobile draft' }], []);
    const queued = storage.get('notes.sync.outbox.v1');
    queued[0].conflict = true; queued[0].payload.notes[0].last_modified += 100;
    await disk.set('notes.sync.outbox.v1', queued);
    await expectAsync(runtime.resolveConflicts()).toBeRejectedWithError('conflictDraftReadFailed');
    expect(storage.get('notes.sync.outbox.v1')).toEqual(queued);
    expect(runtime.snapshot().notes.length).toBe(1);
    expect(runtime.snapshot().notes[0].title).toBe('Mobile draft');
  });
  for (const missing of [true, false]) it('recovers the latest authenticated queued draft when the visible draft is missing or stale; missing=' + missing, async () => {
    signedIn(); await start(); await runtime.save([note()], []); await runtime.sync();
    const original = runtime.snapshot().notes[0];
    const keys = new CryptoKeyService(); await keys.importEAK(root);
    const server = remote.get(original.id);
    remote.set(original.id, { ...server, title: packCipherBlob(await keys.encryptText('Desktop draft', original.id + '#title')),
      last_modified: server.last_modified + 500, edit_session: 'other-desktop-session' });
    await runtime.save([{ ...original, title: 'Older local draft' }], []);
    const older = JSON.parse(storage.get('notes'));
    await runtime.save([{ ...runtime.snapshot().notes[0], title: 'Newest queued draft', html: '<p>Newest</p><p><br></p><p>Saved offline</p>', folder: 'Work' }], ['Work']);
    await runtime.sync();
    expect(runtime.snapshot().conflicts).toContain(original.id);
    await disk.set('notes', JSON.stringify(missing ? [] : older));
    runtime.dispose(); await start();
    await runtime.resolveConflicts();
    const titles = runtime.snapshot().notes.map((n: any) => n.title).sort();
    expect(titles).toEqual((missing ? ['Desktop draft', 'Newest queued draft'] : ['Desktop draft', 'Newest queued draft', 'Older local draft']).sort());
    const recovered = runtime.snapshot().notes.find((n: any) => n.title === 'Newest queued draft');
    expect(recovered.html).toBe('<p>Newest</p><p><br></p><p>Saved offline</p>');
    expect(recovered.folder).toBe('Work');
    const ids = runtime.snapshot().notes.map((n: any) => n.id).sort();
    for (let retry = 0; retry < 3; retry++) { await runtime.resolveConflicts(); await runtime.sync(); }
    runtime.dispose(); await start(); await runtime.sync();
    expect(runtime.snapshot().notes.map((n: any) => n.id).sort()).toEqual(ids);
    expect(runtime.snapshot().conflicts).toEqual([]);
    expect(storage.get('notes.sync.outbox.v1')).toEqual([]);
  });
  for (const failedStep of ['download', 'decrypt', 'storage']) it('identifies conflict resolution ' + failedStep + ' failures without exposing notes or losing the queue', async () => {
    signedIn(); await start(); await runtime.save([note()], []); await runtime.sync();
    const original = runtime.snapshot().notes[0];
    const keys = new CryptoKeyService(); await keys.importEAK(root);
    const server = remote.get(original.id);
    remote.set(original.id, { ...server, title: packCipherBlob(await keys.encryptText('Server draft', original.id + '#title')),
      last_modified: server.last_modified + 500, edit_session: 'separate-desktop-edit-session' });
    await runtime.save([{ ...original, title: 'Local draft retained' }], []); await runtime.sync();
    const queued = structuredClone(storage.get('notes.sync.outbox.v1'));
    const saved = storage.get('notes');
    if (failedStep === 'download') {
      http.post.and.callFake((url: string) => url.endsWith('/download')
        ? throwError(() => ({status: 503, message: 'Sensitive server response must not escape'}))
        : throwError(() => Error('Unexpected request during failed resolution')));
    } else if (failedStep === 'decrypt') {
      remote.set(original.id, {...remote.get(original.id), title: 'invalid encrypted value'});
    } else {
      const write = disk.set;
      disk.set = async (key: string, value: any) => {
        if (key === 'notes') throw Error('Sensitive device path must not escape');
        return write(key, value);
      };
    }
    const expected = {download: 'conflictRemoteReadFailed', decrypt: 'conflictRemoteDecryptFailed', storage: 'conflictLocalWriteFailed'};
    await expectAsync(runtime.resolveConflicts()).toBeRejectedWithError(expected[failedStep as keyof typeof expected]);
    expect(storage.get('notes.sync.outbox.v1')).toEqual(queued);
    expect(storage.get('notes')).toEqual(saved);
    expect(runtime.snapshot().notes.some((n: any) => n.title === 'Local draft retained')).toBeTrue();
  });
  for (const laterFailure of ['missing', 'newer', 'cipher']) it('does not create a copy of the first conflict when a later conflict fails: ' + laterFailure, async () => {
    signedIn(); await start();
    const first = note('First local note');
    const second = {...note('Second local note'), id: '98af727c-f8c0-4b2d-b70e-9f1fb216b991'};
    await runtime.save([first, second], []); await runtime.sync();
    const originals = runtime.snapshot().notes;
    const keys = new CryptoKeyService(); await keys.importEAK(root);
    for (const n of originals) {
      const server = remote.get(n.id);
      remote.set(n.id, {...server, title: packCipherBlob(await keys.encryptText('Desktop ' + n.id, n.id + '#title')),
        last_modified: server.last_modified + 500, edit_session: 'other-desktop-session'});
    }
    await runtime.save(originals.map((n: any) => ({...n, title: 'Phone ' + n.id})), []); await runtime.sync();
    if (laterFailure === 'missing') {
      const saved = JSON.parse(storage.get('notes'));
      await disk.set('notes', JSON.stringify(saved.filter((n: any) => n.id !== second.id)));
      const damaged = structuredClone(storage.get('notes.sync.outbox.v1'));
      for (const op of damaged) for (const n of op.payload.notes) if (n.id === second.id) n.text = 'unreadable queued draft';
      await disk.set('notes.sync.outbox.v1', damaged);
      runtime.dispose(); await start();
    } else if (laterFailure === 'newer') {
      const queued = structuredClone(storage.get('notes.sync.outbox.v1'));
      for (const op of queued) for (const n of op.payload.notes) if (n.id === second.id) n.last_modified += 1000;
      await disk.set('notes.sync.outbox.v1', queued);
    } else remote.set(second.id, {...remote.get(second.id), title: 'invalid encrypted title'});
    const before = runtime.snapshot().notes.map((n: any) => n.id);
    const saved = storage.get('notes');
    const queued = structuredClone(storage.get('notes.sync.outbox.v1'));
    await expectAsync(runtime.resolveConflicts()).toBeRejected();
    expect(runtime.snapshot().notes.map((n: any) => n.id)).toEqual(before);
    expect(storage.get('notes')).toEqual(saved);
    expect(storage.get('notes.sync.outbox.v1')).toEqual(queued);
  });
  it('uses real password encryption for note locks', async () => {
    await start(); const view = note(); await runtime.save([view], []);
    await runtime.protectNote(view.id, 'six-six'); await runtime.save([{ ...view, locked: true }], []);
    runtime.lockNote(view.id);
    expect(runtime.snapshot().notes[0].html).toBe('');
    expect(storage.get('notes')).not.toContain('Private content');
    expect(() => runtime.unlockNote(view.id, 'wrong-password')).toThrow();
    expect(runtime.unlockNote(view.id, 'six-six').text).toBe('<p>Private content</p>');
  });
  it('does not unlock the app with an incorrect password after reload', async () => {
    await start(); await runtime.save([note()], []); await runtime.setAppLock('six-six');
    expect(storage.get('notes')).not.toContain('Private content');
    await runtime.lockApp(); runtime.dispose(); await start();
    expect(runtime.snapshot().appLocked).toBeTrue();
    await expectAsync(runtime.unlockApp('wrong-password')).toBeRejected();
    expect(runtime.snapshot().appLocked).toBeTrue();
    await runtime.unlockApp('six-six');
    expect(runtime.snapshot().notes[0].title).toBe('Private title');
  });
  for (const folders of [null, '[]']) it('unlocks original localStorage notes without a separately encrypted folder collection: ' + folders, async () => {
    const original = JSON.stringify([{ id: 'original-local', title: 'Only on this phone', text: '<p>First</p><p><br></p><p>Last</p>', deleted: false }]);
    const encrypted = new CryptoService().encrypt(original, 'original-code');
    localStorage.setItem('notes', encrypted);
    localStorage.setItem('app_password_challenge', '1');
    if (folders !== null) localStorage.setItem('folders', folders);
    await start();
    expect(runtime.snapshot().appLocked).toBeTrue();
    await expectAsync(runtime.unlockApp('incorrect-code')).toBeRejectedWithError('wrongPassword');
    expect(runtime.snapshot().appLocked).toBeTrue();
    expect(storage.get('notes')).toBe(encrypted);
    await runtime.unlockApp('original-code');
    expect(runtime.snapshot().appLocked).toBeFalse();
    expect(runtime.snapshot().notes[0].html).toBe('<p>First</p><p><br></p><p>Last</p>');
    expect(storage.get('notes')).toBe(encrypted);
    expect(localStorage.getItem('notes')).toBe(encrypted);
    runtime.dispose(); await start();
    await runtime.unlockApp('original-code');
    expect(runtime.snapshot().notes[0].title).toBe('Only on this phone');
  });
  for (const staleMarker of [false, true]) it('preserves six encrypted offline folders and notes with an app code; stale marker: ' + staleMarker, async () => {
    const crypto = new CryptoService();
    const folders = Array.from({ length: 6 }, (_, i) => ({ id: 'old-folder-' + i, name: 'Offline folder ' + i, deleted: false }));
    const notes = folders.map((folder, i) => ({ id: 'old-note-' + i, folder: folder.name, folder_id: folder.id,
      title: 'Offline note ' + i, text: '<p>First</p><p><br></p><p>Last</p>', deleted: false }));
    const rawNotes = crypto.encrypt(JSON.stringify(notes), 'old-app-code');
    const rawFolders = crypto.encrypt(JSON.stringify(folders), 'old-app-code');
    localStorage.setItem('notes', rawNotes); localStorage.setItem('folders', rawFolders);
    localStorage.setItem('app_password_challenge', '1');
    if (staleMarker) {
      storage.set('storage_migration_version', '1'); storage.set('notes', '[]'); storage.set('folders', '[]');
    }
    await start();
    expect(runtime.snapshot().appLocked).toBeTrue();
    await expectAsync(runtime.unlockApp('wrong-code')).toBeRejectedWithError('wrongPassword');
    expect(runtime.snapshot().appLocked).toBeTrue();
    expect(storage.get('notes')).toBe(rawNotes); expect(localStorage.getItem('notes')).toBe(rawNotes);
    await runtime.unlockApp('old-app-code');
    expect(runtime.snapshot().loggedIn).toBeFalse();
    expect(runtime.snapshot().folders).toEqual(folders.map(folder => folder.name));
    expect(runtime.snapshot().notes.map((note: any) => note.id)).toEqual(notes.map(note => note.id));
    expect(storage.get('notes')).toBe(rawNotes); expect(storage.get('folders')).toBe(rawFolders);
    runtime.dispose(); await start(); await runtime.unlockApp('old-app-code');
    expect(runtime.snapshot().folders.length).toBe(6);
    expect(runtime.snapshot().notes.every((note: any) => note.html === '<p>First</p><p><br></p><p>Last</p>')).toBeTrue();
  });
  it('does not recover old guest notes into an authenticated empty account', async () => {
    signedIn(); storage.set('storage_migration_version', '1'); storage.set('notes', '[]'); storage.set('folders', '[]');
    const raw = new CryptoService().encrypt(JSON.stringify([{ id: 'guest-only', title: 'Other profile', text: '<p>Guest</p>' }]), 'guest-code');
    localStorage.setItem('notes', raw); localStorage.setItem('app_password_challenge', '1');
    await start();
    expect(runtime.snapshot().loggedIn).toBeTrue(); expect(runtime.snapshot().appLocked).toBeFalse();
    expect(runtime.snapshot().notes).toEqual([]); expect(storage.get('notes')).toBe('[]');
    expect(localStorage.getItem('notes')).toBe(raw); expect(storage.has('notes.localstorage.repair.v1')).toBeFalse();
  });
  it('resets locked local data without deleting synced notes from the server', async () => {
    signedIn(); await start(); await runtime.save([note()], ['Personal']);
    await runtime.sync();
    expect(remote.size).toBe(1);
    await runtime.setAppLock('six-six'); await runtime.lockApp();
    storage.set('notes.design.preferences.v1', { haptics: false });
    localStorage.setItem('notes', 'old-local-copy');
    const requests = http.post.calls.count();
    await runtime.resetLocalApp();
    expect(secure.size).toBe(0);
    expect(storage.has('notes')).toBeFalse();
    expect(storage.has('notes.design.preferences.v1')).toBeFalse();
    expect(storage.get('notes.design.database-import.v1').state).toBe('complete');
    expect(localStorage.getItem('notes')).toBeNull();
    expect(remote.size).toBe(1);
    expect(http.post.calls.count()).toBe(requests);
    await start();
    expect(runtime.snapshot().notes.length).toBe(0);
    expect(runtime.snapshot().appLocked).toBeFalse();
    expect(runtime.snapshot().loggedIn).toBeFalse();
  });
  function loginResult(id: string, email: string) {
    const session = { accountId: id, email, token: '2|' + id.padEnd(40, 'b'),
      expiresAt: new Date(Date.now() + 60000).toISOString(), keyEnvelope: btoa('e'.repeat(60)),
      rootKey: Uint8Array.from(atob(root), value => value.charCodeAt(0)) };
    return { identity: session, response: { response_code: 200, token: session.token, user: { id, email, auth_version: 2 } } };
  }
  it('switches stale signed-out accounts without uploading their local notes to the new account', async () => {
    spyOnProperty(navigator, 'onLine', 'get').and.returnValue(false);
    signedIn(); await start(); await runtime.save([note('Account A unsynced')], ['A folder']);
    secure.delete('ssToken'); runtime.dispose(); await start();
    const oldOutbox = structuredClone(storage.get('notes.sync.outbox.v1'));
    const login = spyOn(AuthService.prototype, 'signIn').and.callFake(async email => email.startsWith('other')
      ? loginResult('456', email) : loginResult('123', email));
    await runtime.signIn('other@example.invalid', 'synthetic-password');
    expect(login).toHaveBeenCalledWith('other@example.invalid', 'synthetic-password', true);
    expect(runtime.snapshot().notes.length).toBe(0);
    expect(runtime.snapshot().folders.length).toBe(0);
    expect(http.post).not.toHaveBeenCalled();
    await runtime.save([{ ...note('Account B unsynced'), id: '8b6a4816-d6bc-4684-8f68-04c50391b0a5' }], ['B folder']);
    await runtime.signIn('runtime@example.invalid', 'synthetic-password');
    expect(runtime.snapshot().notes.map((n: any) => n.title)).toEqual(['Account A unsynced']);
    expect(runtime.snapshot().folders).toEqual(['A folder']);
    expect(JSON.stringify(storage.get('notes.sync.outbox.v1'))).toBe(JSON.stringify(oldOutbox));
    await runtime.signIn('other@example.invalid', 'synthetic-password');
    expect(runtime.snapshot().notes.map((n: any) => n.title)).toEqual(['Account B unsynced']);
    expect(runtime.snapshot().folders).toEqual(['B folder']);
    expect(http.post).not.toHaveBeenCalled();
    runtime.dispose(); await start();
    expect(runtime.snapshot().notes.map((n: any) => n.title)).toEqual(['Account B unsynced']);
  });
  it('invalid credentials preserve the original account and local edits', async () => {
    spyOnProperty(navigator, 'onLine', 'get').and.returnValue(false);
    signedIn(); await start(); await runtime.save([note('Keep my local note')], []);
    const before = storage.get('notes'), token = secure.get('ssToken');
    spyOn(AuthService.prototype, 'signIn').and.resolveTo({ response: { response_code: 401 } });
    await expectAsync(runtime.signIn('other@example.invalid', 'synthetic-wrong')).toBeRejectedWithError('loginFailed');
    expect(storage.get('notes')).toBe(before); expect(secure.get('ssToken')).toBe(token);
    expect(runtime.snapshot().notes[0].title).toBe('Keep my local note');
  });
  it('a failed profile write cannot replace the old session or lose its notes', async () => {
    spyOnProperty(navigator, 'onLine', 'get').and.returnValue(false);
    signedIn(); await start(); await runtime.save([note('Preserve on disk failure')], []);
    spyOn(AuthService.prototype, 'signIn').and.resolveTo(loginResult('456', 'other@example.invalid'));
    const write = disk.set;
    disk.set = async (key: string, value: any) => { if (key.startsWith('notes.local-profile.v1:')) throw new Error('disk failed'); return write(key, value); };
    const token = secure.get('ssToken');
    await expectAsync(runtime.signIn('other@example.invalid', 'synthetic-password')).toBeRejected();
    expect(secure.get('ssToken')).toBe(token);
    expect(runtime.snapshot().notes[0].title).toBe('Preserve on disk failure');
  });
  it('restores the prior local account after an interrupted session installation', async () => {
    spyOnProperty(navigator, 'onLine', 'get').and.returnValue(false);
    signedIn(); await start(); await runtime.save([note('Survives interrupted switch')], []);
    const before = storage.get('notes'), token = secure.get('ssToken');
    spyOn(AuthService.prototype, 'signIn').and.resolveTo(loginResult('456', 'other@example.invalid'));
    spyOn(AuthService.prototype, 'prepareProtectedSession').and.rejectWith(new Error('secure store failed'));
    await expectAsync(runtime.signIn('other@example.invalid', 'synthetic-password')).toBeRejectedWithError('localAccountReloadRequired');
    expect(storage.get('notes')).toBe(before); expect(secure.get('ssToken')).toBe(token);
    await start();
    expect(runtime.snapshot().notes[0].title).toBe('Survives interrupted switch');
    expect(runtime.snapshot().user.email).toBe('runtime@example.invalid');
  });
  it('hides empty legacy folders like desktop and never assigns unfiled notes to them', async () => {
    await start(); await runtime.save([note('Unfiled note')], []); runtime.dispose();
    const blankId = '41d4b853-b835-443f-900c-3908436ed231';
    storage.set('folders', JSON.stringify([{ id: blankId, name: '', deleted: false, last_modified: Date.now() }]));
    await start();
    expect(runtime.snapshot().folders).toEqual([]);
    expect(runtime.snapshot().notes[0].folder).toBe('');
    await runtime.save(runtime.snapshot().notes, runtime.snapshot().folders);
    expect(JSON.parse(storage.get('notes'))[0].folder_id).toBeNull();
    expect(JSON.parse(storage.get('folders')).some((f: any) => f.id === blankId && !f.deleted)).toBeTrue();
  });
  it('redownloads an acknowledged note with an unresolved folder instead of permanently caching the missing membership', async () => {
    signedIn();
    const id = note().id, oldId = crypto.randomUUID(), activeId = crypto.randomUUID();
    storage.set('notes', JSON.stringify([{ id, title: 'Fixture', text: '<p>Retained fixture</p>', folder: '', folder_id: oldId, last_modified: 100, base_version: 100 }]));
    storage.set('folders', JSON.stringify([{ id: oldId, name: '', deleted: true, last_modified: 200 }, { id: activeId, name: 'Dudu', last_modified: 300 }]));
    const keys = new CryptoKeyService(); await keys.importEAK(root);
    remote.set(id, { id, title: packCipherBlob(await keys.encryptText('Fixture', id + '#title')),
      text: packCipherBlob(await keys.encryptText('<p>Retained fixture</p>', id)), folder_id: oldId,
      folder: packCipherBlob(await keys.encryptText('Dudu', oldId + '#folder-name')), last_modified: 100 });
    remoteFolders = [{ id: oldId, name: '', deleted: true, last_modified: 200 },
      { id: activeId, name: packCipherBlob(await keys.encryptText('Dudu', activeId + '#folder-name')), last_modified: 300 }];
    await start(); await runtime.sync();
    const downloads = () => http.post.calls.allArgs().filter((args: any[]) => args[0].endsWith('/download'));
    expect(downloads()[0][1].known_notes[id]).toBeUndefined();
    expect(runtime.snapshot().notes[0].folder).toBe('Dudu');
    expect(runtime.snapshot().notes[0].html).toBe('<p>Retained fixture</p>');
    expect(JSON.parse(storage.get('notes'))[0].folder_id).toBe(activeId);
    await runtime.sync();
    expect(downloads()[downloads().length - 1][1].known_notes[id]).toBe(100);
  });
  it('logs out after sync, removes session access and preserves the account profile for later login', async () => {
    const revoke = spyOn(IdentityAuthService.prototype, 'logout').and.resolveTo();
    signedIn(); await start(); await runtime.save([note()], []); await runtime.sync();
    await runtime.logout();
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(runtime.snapshot().loggedIn).toBeFalse();
    expect(runtime.snapshot().notes).toEqual([]);
    for (const key of ['ssToken', 'ssUser', 'ssEakB64', 'ssEakB64_Encrypted']) expect(secure.has(key)).toBeFalse();
    const profiles = new LocalAccountProfiles(disk, { getItem: async (key: string) => secure.get(key) || null } as any);
    const profile = await profiles.load('123');
    expect(profile?.notes[0].title).toBe('Private title');
    expect(profile?.notes[0].text).toBe('<p>Private content</p>');
  });
  it('logs out offline, preserves unsent notes and folders, and resumes them after the same account signs in', async () => {
    const online = spyOnProperty(navigator, 'onLine', 'get').and.returnValue(false);
    const revoke = spyOn(IdentityAuthService.prototype, 'logout').and.rejectWith(new Error('network unavailable'));
    signedIn(); await start(); await runtime.save([note('Unsent', '<p>First</p><p><br></p><p>Last</p>')], ['Personal']);
    await runtime.logout();
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(secure.has('ssToken')).toBeFalse();
    expect(runtime.snapshot().notes).toEqual([]);
    const profiles = new LocalAccountProfiles(disk, {getItem:async (key:string)=>secure.get(key)||null} as any);
    const saved = await profiles.load('123');
    expect(saved?.notes[0].title).toBe('Unsent');
    expect(saved?.notes[0].text).toBe('<p>First</p><p><br></p><p>Last</p>');
    expect(saved?.folders[0].name).toBe('Personal');
    expect(saved?.outbox.length).toBeGreaterThan(0);
    expect(remote.size).toBe(0);
    runtime.dispose(); await start();
    spyOn(AuthService.prototype, 'signIn').and.callFake(async()=>loginResult('123','runtime@example.invalid'));
    await runtime.signIn('runtime@example.invalid','synthetic-password');
    expect(runtime.snapshot().notes[0].title).toBe('Unsent');
    online.and.returnValue(true); await runtime.sync();
    expect(remote.has(note().id)).toBeTrue();
    expect(runtime.snapshot().notes[0].html).toBe('<p>First</p><p><br></p><p>Last</p>');
  });
  it('clears a stale login prompt only when a subsequent foreground download succeeds', async () => {
    signedIn(); await start(); await runtime.save([note()], []); await runtime.sync();
    const normal = http.post;
    http.post = () => throwError(() => ({status:401}));
    await expectAsync(runtime.sync()).toBeRejected();
    expect(runtime.snapshot().reauthenticationRequired).toBeTrue();
    const inbox = spyOn(BackgroundNotesSyncService.prototype, 'readDownloaded').and.resolveTo({responses:[{notes:[],folders:[]}]});
    http.post = () => throwError(() => ({status:503}));
    await runtime.sync();
    expect(runtime.snapshot().reauthenticationRequired).toBeTrue();
    inbox.and.resolveTo({responses:[]}); http.post = normal;
    await runtime.sync();
    expect(runtime.snapshot().reauthenticationRequired).toBeFalse();
    expect(runtime.snapshot().notes[0].title).toBe(note().title);
  });
  it('does not silently mark a failed foreground download successful when an offline inbox was available', async () => {
    signedIn(); await start();
    spyOn(BackgroundNotesSyncService.prototype, 'readDownloaded').and.resolveTo({responses:[{notes:[],folders:[]}]});
    http.post.and.returnValue(throwError(()=>({status:503})));
    await runtime.sync();
    expect(runtime.snapshot().failure).toBe('syncPending');
    expect(runtime.snapshot().reauthenticationRequired).toBeFalse();
  });
  it('an app password change keeps the account available after a cold start', async () => {
    signedIn(); await start(); await runtime.save([note()], []); await runtime.sync();
    await runtime.setAppLock('app-code-1'); await runtime.setAppLock('app-code-2');
    await runtime.lockApp(); runtime.dispose(); await start();
    await expectAsync(runtime.unlockApp('app-code-1')).toBeRejectedWithError('wrongPassword');
    await runtime.unlockApp('app-code-2'); await runtime.sync();
    expect(runtime.snapshot().notes[0].html).toBe(note().html);
    expect(runtime.snapshot().loggedIn).toBeTrue();
    expect(secure.has('ssEakB64')).toBeFalse();
    await runtime.setAppLock(null);
    expect(secure.get('ssEakB64')).toBe(root);
    expect(secure.has('ssEakB64_Encrypted')).toBeFalse();
  });
  it('a new local save serialized after a lock cannot overwrite the encrypted collection', async () => {
    await start(); await runtime.save([note()],[]); await runtime.setAppLock('app-code');
    const lock = runtime.lockApp();
    await expectAsync(runtime.save([note('Late write')],[])).toBeRejectedWithError('notesLocked');
    await lock; await runtime.unlockApp('app-code');
    expect(runtime.snapshot().notes[0].title).toBe(note().title);
  });
  it('a sync 401 cannot prevent logout or discard the account profile', async () => {
    signedIn(); await start(); await runtime.save([note('Kept after 401')], []); await runtime.sync();
    http.post.and.returnValue(throwError(()=>({status:401})));
    await expectAsync(runtime.sync()).toBeRejected();
    expect(runtime.snapshot().reauthenticationRequired).toBeTrue();
    const requests=http.post.calls.count();
    spyOn(IdentityAuthService.prototype,'logout').and.rejectWith(new Error('revocation unavailable'));
    await runtime.logout();
    expect(http.post.calls.count()).toBe(requests);
    expect(runtime.snapshot().loggedIn).toBeFalse();
    const saved=await new LocalAccountProfiles(disk,{getItem:async(key:string)=>secure.get(key)||null} as any).load('123');
    expect(saved?.notes[0].title).toBe('Kept after 401');
  });
  it('does not remove active access if saving the account profile fails', async () => {
    signedIn(); await start(); await runtime.save([note()], []);
    const revoke=spyOn(IdentityAuthService.prototype,'logout').and.resolveTo();
    spyOn(LocalAccountProfiles.prototype,'begin').and.rejectWith(new Error('disk full'));
    await expectAsync(runtime.logout()).toBeRejectedWithError('disk full');
    expect(secure.get('ssToken')).toBe('a'.repeat(40));
    expect(runtime.snapshot().notes.length).toBe(1);
    expect(revoke).not.toHaveBeenCalled();
  });
  it('prevents edits from being queued into a guest profile while logout is in flight', async () => {
    let release!:()=>void;
    const revoke=spyOn(IdentityAuthService.prototype,'logout').and.returnValue(new Promise<void>(resolve=>release=resolve));
    signedIn(); await start(); await runtime.save([note('Saved before logout')], []);
    const work=runtime.logout(); await waitFor(()=>revoke.calls.count()===1);
    await expectAsync(runtime.save([note('Must not enter guest profile')],[])).toBeRejectedWithError('logoutPending');
    release(); await work;
    const profile=await new LocalAccountProfiles(disk,{getItem:async(key:string)=>secure.get(key)||null} as any).load('123');
    expect(profile?.notes[0].title).toBe('Saved before logout');
    expect(runtime.snapshot().notes).toEqual([]);
  });
  it('recovers the original profile if local logout cleanup is interrupted', async () => {
    signedIn(); await start(); await runtime.save([note('Crash-safe logout')], []);
    spyOn(IdentityAuthService.prototype,'logout').and.resolveTo();
    const original=LocalAccountProfiles.prototype.commit;
    let first=true;
    spyOn(LocalAccountProfiles.prototype,'commit').and.callFake(async function(this:LocalAccountProfiles) {
      if(first){first=false;throw new Error('synthetic disk failure');}
      return original.call(this);
    });
    await expectAsync(runtime.logout()).toBeRejectedWithError('localAccountReloadRequired');
    await start();
    expect(runtime.snapshot().notes[0].title).toBe('Crash-safe logout');
    expect(JSON.parse(secure.get('ssUser')!).id).toBe('123');
  });
  it('does not replace the local account when reauthentication returns another account ID', async () => {
    signedIn(); await start(); await runtime.save([note('Original account')], []);
    const result=loginResult('456','runtime@example.invalid');
    spyOn(AuthService.prototype,'signIn').and.resolveTo(result);
    await expectAsync(runtime.reauthenticate('runtime@example.invalid','synthetic-password')).toBeRejectedWithError('identityVerificationFailed');
    expect(runtime.snapshot().notes[0].title).toBe('Original account');
    expect(JSON.parse(secure.get('ssUser')!).id).toBe('123');
    expect(result.identity.rootKey.every(byte=>byte===0)).toBeTrue();
  });
  it('offers same-account reauthentication for an expired session from before renewal support', async () => {
    signedIn(); secure.set('ssAuthVersion','2');
    secure.set('ssToken','10|'+ 'a'.repeat(40));
    secure.set('ssIdentitySession',JSON.stringify({accountId:'123',email:'runtime@example.invalid',tokenId:'10',expiresAt:'2000-01-01T00:00:00Z',keyEnvelope:'synthetic'}));
    await start(); await runtime.save([note('Waiting for renewed login')], []);
    expect(runtime.snapshot().reauthenticationRequired).toBeTrue();
    const login=spyOn(AuthService.prototype,'signIn').and.callFake(async()=>loginResult('123','runtime@example.invalid'));
    await expectAsync(runtime.reauthenticate('other@example.invalid','synthetic-password')).toBeRejectedWithError('identityAccountSwitchRequiresLogout');
    expect(login).not.toHaveBeenCalled();
    await runtime.reauthenticate('runtime@example.invalid','synthetic-password'); await runtime.sync();
    expect(runtime.snapshot().reauthenticationRequired).toBeFalse();
    expect(runtime.snapshot().notes[0].title).toBe('Waiting for renewed login');
    expect(remote.has(note().id)).toBeTrue();
  });
  it('uses WebSocket hints to fetch and decrypt remote changes through the Notes API', async () => {
    spyOnProperty(document, 'hidden', 'get').and.returnValue(false);
    class FakeSocket {
      onmessage: any; onopen: any; onclose: any; onerror: any;
      closed = false;
      constructor(readonly url: string) { sockets.push(this); }
      close() { this.closed = true; }
    }
    nativeWebSocket = window.WebSocket;
    (window as any).WebSocket = FakeSocket;
    signedIn(); await start(true);
    await waitFor(() => sockets.length === 1).catch(() => { throw new Error(JSON.stringify({ sockets: sockets.length, online: navigator.onLine, hidden: document.hidden, loggedIn: runtime.snapshot().loggedIn, urls: http.post.calls.allArgs().map((args: any[]) => args[0]) })); });
    expect(sockets[0].url).not.toContain(root);
    expect(sockets[0].url).not.toContain('a'.repeat(40));
    const crypto = new CryptoKeyService(); await crypto.importEAK(root);
    const id = note().id;
    remote.set(id, { id, title: packCipherBlob(await crypto.encryptText('From another device', id + '#title')),
      text: packCipherBlob(await crypto.encryptText('<p>Remote edit</p>', id)), last_modified: Date.now(), folder: '', folder_id: null });
    sockets[0].onmessage({ data: JSON.stringify({ type: 'notes.changed' }) });
    await waitFor(() => runtime.snapshot().notes.some((item: any) => item.title === 'From another device'));
    expect(runtime.snapshot().notes[0].html).toBe('<p>Remote edit</p>');
    runtime.dispose(); expect(sockets[0].closed).toBeTrue();
  });
});
