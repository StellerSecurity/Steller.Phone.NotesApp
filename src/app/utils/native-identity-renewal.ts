import { Capacitor, registerPlugin } from '@capacitor/core';

export interface NativeIdentityBridge {
  ensureIdentitySession(options: { refreshUrl: string }): Promise<{ token: string | null }>;
  suspendIdentityRenewal(): Promise<void>;
  resumeIdentityRenewal(): Promise<void>;
}
const native = registerPlugin<NativeIdentityBridge>('BackgroundNotesSync');

// A missing method on an older native bridge keeps the existing JS path.
// A real native failure must never start a second, competing rotation writer.
const unavailable = (error: any) => error?.code === 'UNIMPLEMENTED';
export async function nativeIdentitySession(refreshUrl: string, fallback: () => Promise<string | null>, current: () => Promise<string | null>, bridge: NativeIdentityBridge = native): Promise<string | null> {
  if (Capacitor.getPlatform() !== 'android') return fallback();
  try {
    const token = (await bridge.ensureIdentitySession({ refreshUrl })).token;
    return token && token === await current() ? token : null;
  }
  catch (error) { if (unavailable(error)) return fallback(); throw error; }
}
export async function suspendNativeIdentity(): Promise<void> {
  if (Capacitor.getPlatform() !== 'android') return;
  try { await native.suspendIdentityRenewal(); } catch (error) { if (!unavailable(error)) throw error; }
}
export async function resumeNativeIdentity(): Promise<void> {
  if (Capacitor.getPlatform() !== 'android') return;
  try { await native.resumeIdentityRenewal(); } catch (error) { if (!unavailable(error)) throw error; }
}
