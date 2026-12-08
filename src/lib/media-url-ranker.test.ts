import { describe, it, expect } from 'vitest';
import {
  isInterceptableDirectVideoUrl,
  isInterceptableStreamUrl,
  pickBetterMediaCandidate,
  scoreExtractedMediaUrl,
} from './media-url-ranker';

describe('media-url-ranker', () => {
  it('recognizes real streaming manifests and rejects web manifests and .ts segments', () => {
    expect(isInterceptableStreamUrl('https://cdn.example.test/hls/master.m3u8?token=abc')).toBe(true);
    expect(isInterceptableStreamUrl('https://cdn.example.test/dash/stream.mpd')).toBe(true);
    expect(isInterceptableStreamUrl('https://example.test/manifest.json')).toBe(false);
    expect(isInterceptableStreamUrl('https://example.test/site.webmanifest')).toBe(false);
    expect(isInterceptableStreamUrl('https://cdn.example.test/hls/seg-001.ts')).toBe(false);
  });

  it('recognizes direct video URLs and ignores javascript:/blob: URLs', () => {
    expect(isInterceptableDirectVideoUrl('https://cdn.example.test/videos/1080p.mp4?exp=123')).toBe(true);
    expect(isInterceptableDirectVideoUrl('https://cdn.example.test/videos/clip.webm')).toBe(true);
    expect(isInterceptableDirectVideoUrl('blob:https://example.test/1234-5678')).toBe(false);
    expect(isInterceptableDirectVideoUrl('javascript:void(0)')).toBe(false);
  });

  it('replaces an intercepted preview clip when a real .mp4 arrives later', () => {
    const preview = 'https://cdn.example.test/preview/hover_123.mp4';
    const real = 'https://cdn.example.test/media/123_720p.mp4';
    expect(pickBetterMediaCandidate(preview, real, true)).toBe(real);
  });

  it('keeps a real .mp4 when a preview clip arrives later', () => {
    const real = 'https://cdn.example.test/media/123_720p.mp4';
    const preview = 'https://cdn.example.test/preview/hover_123.mp4';
    expect(pickBetterMediaCandidate(real, preview, true)).toBe(real);
  });

  it('lets a DOM-extracted real .mp4 beat a network-intercepted preview clip', () => {
    const domReal = 'https://cdn.example.test/files/full_video.mp4';
    const networkPreview = 'https://cdn.example.test/thumbs/preview.mp4';
    expect(pickBetterMediaCandidate(domReal, networkPreview, false)).toBe(domReal);
  });

  it('lets a real .m3u8 stream beat both preview clips and direct .mp4 files', () => {
    const preview = 'https://cdn.example.test/preview/hover.mp4';
    const mp4 = 'https://cdn.example.test/files/full.mp4';
    const m3u8 = 'https://cdn.example.test/hls/master.m3u8';

    expect(scoreExtractedMediaUrl(m3u8)).toBeGreaterThan(scoreExtractedMediaUrl(mp4));
    expect(pickBetterMediaCandidate(preview, m3u8, false)).toBe(m3u8);
    expect(pickBetterMediaCandidate(mp4, m3u8, false)).toBe(m3u8);
  });
});
