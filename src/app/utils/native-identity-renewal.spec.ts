import { Capacitor } from '@capacitor/core';
import { nativeIdentitySession, NativeIdentityBridge } from './native-identity-renewal';

describe('Native identity compatibility', () => {
  const endpoint = 'https://stellarprivatenotesuiappapiprod.stellarsecurity.com/api/v2/auth/refresh';
  function bridge(call: () => Promise<{token: string | null}>): NativeIdentityBridge {
    return {ensureIdentitySession:call,suspendIdentityRenewal:async()=>{},resumeIdentityRenewal:async()=>{}};
  }
  it('keeps the existing renewal implementation on web and iOS', async () => {
    const platform=spyOn(Capacitor,'getPlatform');
    for (const name of ['web','ios']) {
      platform.and.returnValue(name);
      const old=jasmine.createSpy('existing renewal').and.resolveTo('existing');
      const call=jasmine.createSpy('native call').and.rejectWith(Error('must not run'));
      expect(await nativeIdentitySession(endpoint,old,async()=>null,bridge(call))).toBe('existing');
      expect(old).toHaveBeenCalledTimes(1);expect(call).not.toHaveBeenCalled();
    }
  });
  it('retains the JS fallback for an older native bridge', async () => {
    spyOn(Capacitor,'getPlatform').and.returnValue('android');
    const old=jasmine.createSpy('existing renewal').and.resolveTo('legacy-native');
    expect(await nativeIdentitySession(endpoint,old,async()=>null,bridge(async()=>{throw{code:'UNIMPLEMENTED'}}))).toBe('legacy-native');
    expect(old).toHaveBeenCalledTimes(1);
  });
  it('does not start a competing JS rotation after a real native failure', async () => {
    spyOn(Capacitor,'getPlatform').and.returnValue('android');
    const old=jasmine.createSpy('competing renewal');
    await expectAsync(nativeIdentitySession(endpoint,old,async()=>null,bridge(async()=>{throw Error('offline')}))).toBeRejectedWithError('offline');
    expect(old).not.toHaveBeenCalled();
  });
  it('rejects a late token after logout or a session switch', async () => {
    spyOn(Capacitor,'getPlatform').and.returnValue('android');
    const old=jasmine.createSpy('competing renewal');
    expect(await nativeIdentitySession(endpoint,old,async()=>null,bridge(async()=>({token:'old'})))).toBeNull();
    expect(await nativeIdentitySession(endpoint,old,async()=>'new',bridge(async()=>({token:'old'})))).toBeNull();
    expect(await nativeIdentitySession(endpoint,old,async()=>'current',bridge(async()=>({token:'current'})))).toBe('current');
    expect(old).not.toHaveBeenCalled();
  });
});
