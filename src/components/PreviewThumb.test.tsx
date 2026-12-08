import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import browser from 'webextension-polyfill';
import { PreviewThumb } from './PreviewThumb';
import { type VideoData } from '../types/schemas';

const mocks = vi.hoisted(() => ({
  getPreviewForVideo: vi.fn(),
}));

vi.mock('../lib/dashboard-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/dashboard-utils')>();
  return {
    ...actual,
    getPreviewForVideo: mocks.getPreviewForVideo,
  };
});

function createVideoFixture(overrides: Partial<VideoData> = {}): VideoData {
  return {
    url: 'https://example.test/watch/123',
    rawVideoSrc: 'https://cdn.example.test/videos/123.mp4',
    title: 'Sample Video',
    type: 'video',
    domain: 'example.test',
    timestamp: 1700000000000,
    ...overrides,
  };
}

describe('PreviewThumb', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders frame sequence when IndexedDB returns application/json;charset=utf-8', async () => {
    const frameA = 'data:image/webp;base64,' + 'A'.repeat(120);
    const frameB = 'data:image/webp;base64,' + 'B'.repeat(120);
    const payload = JSON.stringify({
      isFrames: true,
      frames: [frameA, frameB],
    });
    const blob = new Blob([payload], { type: 'application/json;charset=utf-8' });
    mocks.getPreviewForVideo.mockResolvedValue(blob);

    render(<PreviewThumb video={createVideoFixture()} />);

    const img = await screen.findByAltText('Sample Video') as HTMLImageElement;
    expect(img.src).toBe(frameA);
  });

  it('recovers on hover even if legacy record has previewStatus="failed"', async () => {
    const frameC = 'data:image/webp;base64,' + 'C'.repeat(120);
    const payload = JSON.stringify({
      isFrames: true,
      frames: [frameC],
    });
    const blob = new Blob([payload], { type: 'application/json;charset=utf-8' });

    mocks.getPreviewForVideo
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(blob);

    const sendMessageSpy = vi.spyOn(browser.runtime, 'sendMessage').mockResolvedValue({ success: true } as any);

    const { container } = render(
      <PreviewThumb video={createVideoFixture({ previewStatus: 'failed' })} />,
    );

    const root = container.firstElementChild as HTMLElement;
    fireEvent.mouseEnter(root);

    await waitFor(() => {
      expect(sendMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'generate_preview' }),
      );
    });

    const img = await screen.findByAltText('Sample Video') as HTMLImageElement;
    expect(img.src).toBe(frameC);
  });

  it('displays static video.thumbnail image fallback when no IndexedDB preview exists yet', async () => {
    mocks.getPreviewForVideo.mockResolvedValue(null);

    render(
      <PreviewThumb
        video={createVideoFixture({ thumbnail: 'https://cdn.example.test/thumbs/poster.jpg' })}
      />,
    );

    const img = await screen.findByAltText('Sample Video') as HTMLImageElement;
    expect(img.src).toBe('https://cdn.example.test/thumbs/poster.jpg');
  });
});
