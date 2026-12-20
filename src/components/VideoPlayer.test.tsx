import React from 'react';
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { render, fireEvent, screen } from '@testing-library/react';
import { VideoPlayer } from './VideoPlayer';

beforeAll(() => {
  // jsdom has no media pipeline.
  Object.defineProperty(HTMLMediaElement.prototype, 'load', { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLMediaElement.prototype, 'play', { configurable: true, value: vi.fn(() => Promise.resolve()) });
  Object.defineProperty(HTMLMediaElement.prototype, 'pause', { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLMediaElement.prototype, 'textTracks', {
    configurable: true,
    get: () => Object.assign([], { addEventListener: vi.fn(), removeEventListener: vi.fn() }),
  });
});

const base = {
  url: 'https://site.test/watch/1',
  title: 'Clip',
  timestamp: 0,
  type: 'video' as const,
  domain: 'site.test',
};

function mainVideo(container: HTMLElement): HTMLVideoElement {
  // The visible player is the one with the autoplay attribute; the other is the scrub helper.
  return container.querySelector('video[autoplay]') as HTMLVideoElement;
}

describe('VideoPlayer link refresh', () => {
  it('plays the refreshed source without being closed and reopened', () => {
    const onRefresh = vi.fn(() => Promise.resolve());
    const { container, rerender } = render(
      <VideoPlayer video={{ ...base, rawVideoSrc: 'https://cdn.test/old.mp4' }} onClose={() => {}} onRefresh={onRefresh} />
    );
    const before = mainVideo(container);
    fireEvent.error(before);

    expect(screen.getByText(/Link Broken or Blocked/i)).toBeTruthy();
    // The element must survive the error, or the refreshed src has nowhere to go.
    expect(mainVideo(container)).toBe(before);

    rerender(
      <VideoPlayer video={{ ...base, rawVideoSrc: 'https://cdn.test/new.mp4' }} onClose={() => {}} onRefresh={onRefresh} refreshCount={1} />
    );
    expect(mainVideo(container).src).toBe('https://cdn.test/new.mp4');
    expect(screen.queryByText(/Link Broken or Blocked/i)).toBeNull();
  });

  it('refreshes an expired link automatically, once per item', () => {
    const onRefresh = vi.fn(() => Promise.resolve());
    const { container, rerender } = render(
      <VideoPlayer video={{ ...base, rawVideoSrc: 'https://cdn.test/old.mp4' }} onClose={() => {}} onRefresh={onRefresh} />
    );
    fireEvent.error(mainVideo(container));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // The fresh link fails too: leave it to the manual button rather than loop.
    rerender(
      <VideoPlayer video={{ ...base, rawVideoSrc: 'https://cdn.test/new.mp4' }} onClose={() => {}} onRefresh={onRefresh} refreshCount={1} />
    );
    fireEvent.error(mainVideo(container));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('does not download the scrub preview source until the seek bar is hovered', () => {
    const { container } = render(
      <VideoPlayer video={{ ...base, rawVideoSrc: 'https://cdn.test/clip.mp4' }} onClose={() => {}} />
    );
    const scrub = container.querySelector('video:not([autoplay])') as HTMLVideoElement;
    expect(scrub).toBeTruthy();
    expect(scrub.getAttribute('src')).toBeNull();
    expect(scrub.getAttribute('preload')).toBe('none');
  });
});
