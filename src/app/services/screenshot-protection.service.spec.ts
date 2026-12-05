import {Capacitor} from '@capacitor/core';
import {Preferences} from '@capacitor/preferences';
import {ScreenshotProtectionService} from './screenshot-protection.service';

describe('Screen protection preference', () => {
  it('is off for a new profile and preserves explicit choices', async () => {
    spyOn(Capacitor, 'getPlatform').and.returnValue('ios');
    const service = new ScreenshotProtectionService();
    const key = 'stellar-screen-protection-default-unit-test';
    (service as any).SCREENSHOT_PROTECTION_KEY = key;
    try { for (const [value, expected] of [[null, false], ['true', true], ['false', false], ['invalid', false]] as const) {
      if (value === null) await Preferences.remove({key});
      else await Preferences.set({key, value});
      expect(await service.isEnabled()).toBe(expected);
    } } finally { await Preferences.remove({key}); }
  });
});
