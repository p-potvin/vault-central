import { looksLikePreviewMedia } from './stale-links';

const STREAM_EXTENSION_RE = /\.(m3u8|mpd)(\?|$)/i;
const DIRECT_VIDEO_EXTENSION_RE = /\.(mp4|webm|flv|mkv|mov|m4v)(\?|$)/i;
const MEDIA_KEYWORD_RE = /(video|player|embed|watch|clip|media|vod)/i;

function extractPathname(rawUrl: string): string {
  try {
    return new URL(rawUrl).pathname;
  } catch {
    return rawUrl.split(/[?#]/)[0] ?? rawUrl;
  }
}

/**
 * True only for real streaming manifests (.m3u8 / .mpd), never for JSON web
 * app manifests (manifest.json, site.webmanifest) or individual .ts chunks.
 */
export function isInterceptableStreamUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || rawUrl.startsWith('javascript:') || rawUrl.startsWith('blob:')) return false;
  return STREAM_EXTENSION_RE.test(extractPathname(rawUrl)) || STREAM_EXTENSION_RE.test(rawUrl);
}

/**
 * True for direct video container URLs (.mp4, .webm, .flv, .mkv, .mov, .m4v).
 */
export function isInterceptableDirectVideoUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || rawUrl.startsWith('javascript:') || rawUrl.startsWith('blob:')) return false;
  return DIRECT_VIDEO_EXTENSION_RE.test(extractPathname(rawUrl)) || DIRECT_VIDEO_EXTENSION_RE.test(rawUrl);
}

/**
 * Score an extracted media URL. Higher is better; preview clips are strongly
 * penalized so a real video or stream always beats a hover preview.
 */
export function scoreExtractedMediaUrl(rawUrl: string | null | undefined): number {
  if (!rawUrl || rawUrl.startsWith('javascript:') || rawUrl.startsWith('blob:')) {
    return Number.NEGATIVE_INFINITY;
  }
  const lower = rawUrl.toLowerCase();
  let score = 0;

  if (isInterceptableStreamUrl(rawUrl)) score += 1200;
  else if (isInterceptableDirectVideoUrl(rawUrl)) score += 1000;

  if (MEDIA_KEYWORD_RE.test(lower)) score += 200;
  if (looksLikePreviewMedia(rawUrl)) score -= 2000;

  return score;
}

/**
 * Choose the better media candidate between `current` and `incoming`.
 * A non-preview source always beats a preview clip. Otherwise the higher score
 * wins, with `preferIncomingOnTie` breaking ties.
 */
export function pickBetterMediaCandidate(
  current: string | null | undefined,
  incoming: string | null | undefined,
  preferIncomingOnTie = false,
): string | null {
  if (!incoming) return current ?? null;
  if (!current) return incoming;
  if (incoming === current) return current;

  const currentIsPreview = looksLikePreviewMedia(current);
  const incomingIsPreview = looksLikePreviewMedia(incoming);

  if (!currentIsPreview && incomingIsPreview) return current;
  if (currentIsPreview && !incomingIsPreview) return incoming;

  const currentScore = scoreExtractedMediaUrl(current);
  const incomingScore = scoreExtractedMediaUrl(incoming);

  if (incomingScore > currentScore) return incoming;
  if (currentScore > incomingScore) return current;

  return preferIncomingOnTie ? incoming : current;
}
