import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getSavedVideos, saveVideos, buildSavedUrlIndex, ensureSavedUrlIndex } from './storage-vault';

describe('Storage Vault', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (global.chrome.storage.local.get as any).mockImplementation((_key: any) => {
      // browser.storage.local.get returns a promise under polyfill
      return Promise.resolve({ savedVideos: [{ url: 'http://existing.com', title: 'Existing' }] });
    });
    
    (global.chrome.storage.local.set as any).mockImplementation((_data: any) => {
      return Promise.resolve();
    });
  });

  it('gets saved videos', async () => {
    const videos = await getSavedVideos();
    expect(videos.length).toBe(1);
    expect(videos[0].title).toBe('Existing');
  });

  it('saves new videos', async () => {
    const newVideos = [{ url: 'http://new.com', title: 'New Video' }] as any;
    await saveVideos(newVideos);
    
    // Check that chrome.storage.local.set was called with data
    expect(global.chrome.storage.local.set).toHaveBeenCalled();
    const setCallArgs = (global.chrome.storage.local.set as any).mock.calls[0][0];
    const saved = setCallArgs['savedVideos'];
    expect(saved.length).toBe(1);
    expect(saved[0].title).toBe('New Video');
  });

  it('writes the lightweight URL index alongside the records', async () => {
    await saveVideos([
      { url: 'http://a.test/1', title: 'A', thumbnail: 'data:image/jpeg;base64,AAAA' },
      { url: 'http://a.test/2', title: 'B' },
    ] as any);
    const args = (global.chrome.storage.local.set as any).mock.calls[0][0];
    // Content scripts read only this key, so it must hold URLs and nothing heavy.
    expect(args['savedVideoUrlIndex']).toEqual(['http://a.test/1', 'http://a.test/2']);
  });

  it('builds the missing URL index once from existing records', async () => {
    (global.chrome.storage.local.get as any).mockImplementation((key: any) =>
      Promise.resolve(key === 'savedVideoUrlIndex' ? {} : { savedVideos: [{ url: 'http://x.test' }, { url: 'http://x.test' }] }));
    await ensureSavedUrlIndex();
    expect(global.chrome.storage.local.set).toHaveBeenCalledWith({ savedVideoUrlIndex: ['http://x.test'] });
  });

  it('leaves an existing URL index alone', async () => {
    (global.chrome.storage.local.get as any).mockImplementation(() => Promise.resolve({ savedVideoUrlIndex: [] }));
    await ensureSavedUrlIndex();
    expect(global.chrome.storage.local.set).not.toHaveBeenCalled();
  });

  it('dedupes and skips empty URLs in the index', () => {
    expect(buildSavedUrlIndex([{ url: 'u1' }, { url: '' }, { url: 'u1' }, { url: 'u2' }] as any)).toEqual(['u1', 'u2']);
  });
});
