import { Capacitor } from '@capacitor/core';
import { BackgroundNotesSyncService } from './background-notes-sync.service';

describe('Background inbox compatibility', () => {
  for (const platform of ['ios','android']) it('preserves legacy online reads without destructive offline reads: '+platform, async () => {
    spyOn(Capacitor,'getPlatform').and.returnValue(platform);
    const service=new BackgroundNotesSyncService();
    const legacy=spyOn(service,'consumeDownloaded').and.resolveTo([{notes:[],folders:[]}]);
    expect(await service.readDownloaded(true)).toEqual({responses:[]});
    expect(legacy).not.toHaveBeenCalled();
    expect(await service.readDownloaded(false)).toEqual({responses:[{notes:[],folders:[]}]});
    expect(legacy).toHaveBeenCalledTimes(1);
  });
});
