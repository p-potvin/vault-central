import browser from 'webextension-polyfill';
import { STORAGE_KEYS, NOTIFICATION_CONFIG } from '../lib/constants';
import { looksLikePreviewMedia } from '../lib/stale-links';

/**
 * [VaultAuth] Content Script (Modernized)
 * --------------------------------------
 * Handles DOM-based video detection, visual status indicators (Hearts),
 * and user notifications with a privacy-first approach (security in service of privacy).
 */

const LOG_PREFIX = "[VaultAuth:content]";

/**
 * This script runs in every tab. Anything it logs stays in that page's console
 * (and keeps referenced objects alive) for the life of the page, so routine
 * tracing is off unless explicitly turned on for debugging.
 */
const DEBUG = false;
const debugLog = (...args: unknown[]) => { if (DEBUG) console.log(LOG_PREFIX, ...args); };

let lastHoveredElement: HTMLElement | null = null;
let lastPointerX = -1;
let lastPointerY = -1;
let mutationTimeout: ReturnType<typeof setTimeout> | null = null;

document.addEventListener("mousemove", (e: MouseEvent) => {
    // Only record; never hit-test here. Hit-testing happens once, at capture time.
    lastHoveredElement = (e.composedPath?.()[0] as HTMLElement || e.target as HTMLElement);
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
}, { passive: true });

document.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.altKey && (e.key === "x" || e.key === "X" || e.code === "KeyX")) {
        debugLog("Alt+X shortcut detected.", lastHoveredElement?.tagName);
        e.preventDefault();
        e.stopPropagation();
        startCaptureFlow();
    }
}, { capture: true });

const HEART_STYLE_ID = "vault-heart-indicator-style";

/** One shared stylesheet per page, instead of a <style> element inside every heart. */
function ensureHeartStyles() {
    if (document.getElementById(HEART_STYLE_ID)) return;
    const styleEl = document.createElement("style");
    styleEl.id = HEART_STYLE_ID;
    styleEl.textContent = `
        .vault-heart-indicator svg {
            width: 14px;
            height: 14px;
            background: #22c55e;
            padding: 4px;
            border-radius: 4px;
            fill: white;
            stroke: white;
            box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -1px rgba(0, 0, 0, 0.06);
        }
        .vault-heart-indicator:hover svg {
            border: 2px dashed white;
            padding: 2px;
        }
    `;
    (document.head || document.documentElement).appendChild(styleEl);
}

function addHeartIndicator(el: HTMLElement) {
    if (!el || el.querySelector(".vault-heart-indicator")) return;
    ensureHeartStyles();

    const style = window.getComputedStyle(el);
    if (style.position === "static") {
        el.style.position = "relative";
    }

    const heart = document.createElement("div");
    heart.className = "vault-heart-indicator";
    const svgNS = "http://www.w3.org/2000/svg";
    const svgEl = document.createElementNS(svgNS, "svg");
    svgEl.setAttribute("viewBox", "0 0 24 24");
    svgEl.setAttribute("fill", "currentColor");
    svgEl.setAttribute("stroke", "none");
    const pathEl = document.createElementNS(svgNS, "path");
    pathEl.setAttribute("d", "M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z");
    svgEl.appendChild(pathEl);
    heart.appendChild(svgEl);

    Object.assign(heart.style, {
        position: "absolute",
        top: "4px",
        left: "4px",
        zIndex: "2147483647",
        pointerEvents: "auto",
        transition: "transform 0.2s cubic-bezier(0.175, 0.885, 0.32, 1.275)"
    });

    el.appendChild(heart);
}

/**
 * Saved page URLs, read from the small SAVED_URL_INDEX key.
 *
 * Deliberately NOT kept fresh with storage.onChanged: a listener there makes the
 * browser deliver every storage write to every tab, and SAVED_VIDEOS writes carry
 * the whole library (old and new value) — a full copy per tab per save, which is
 * what made the browser bloat with many tabs open. Instead the index is re-read
 * when the tab becomes visible again and after this tab's own captures.
 */
let cachedSavedUrls: Set<string> | null = null;

const domainCache = new Map<string, string>();

function getSafeHostname(url: string): string {
    const cached = domainCache.get(url);
    if (cached !== undefined) return cached;
    let hostname = window.location.hostname;
    try { hostname = new URL(url).hostname; } catch { /* keep page hostname */ }
    if (domainCache.size > 200) domainCache.clear();
    domainCache.set(url, hostname);
    return hostname;
}

async function loadSavedUrlIndex(): Promise<Set<string>> {
    try {
        const stored = await browser.storage.local.get(STORAGE_KEYS.SAVED_URL_INDEX);
        const urls = stored[STORAGE_KEYS.SAVED_URL_INDEX];
        return new Set(Array.isArray(urls) ? (urls as string[]) : []);
    } catch (e) {
        debugLog("Could not read saved URL index:", e);
        return new Set();
    }
}

let observerAttached = false;

function syncObserver() {
    const wanted = !!cachedSavedUrls && cachedSavedUrls.size > 0 && !!document.body;
    if (wanted && !observerAttached) {
        observer.observe(document.body, { childList: true, subtree: true });
        observerAttached = true;
    } else if (!wanted && observerAttached) {
        observer.disconnect();
        observerAttached = false;
        if (mutationTimeout) { clearTimeout(mutationTimeout); mutationTimeout = null; }
    }
}

/** Re-read the index; rescan every link only if the saved set actually changed. */
async function refreshSavedUrls() {
    const next = await loadSavedUrlIndex();
    const prev = cachedSavedUrls;
    const changed = !prev || prev.size !== next.size || [...next].some(u => !prev.has(u));
    cachedSavedUrls = next;
    if (changed && prev) {
        document.querySelectorAll("a[data-vault-scanned]").forEach(link => link.removeAttribute('data-vault-scanned'));
        document.querySelectorAll(".vault-heart-indicator").forEach(heart => {
            const link = heart.parentElement as HTMLAnchorElement | null;
            if (link && link.href && !next.has(link.href)) heart.remove();
        });
    }
    syncObserver();
    highlightVaultItems();
}

/**
 * Scans the page for saved videos and marks them
 */
function highlightVaultItems() {
    if (!cachedSavedUrls || cachedSavedUrls.size === 0) return;
    try {
        // Only anchors not scanned yet: O(new links) on infinitely scrolling pages.
        const links = document.querySelectorAll<HTMLAnchorElement>("a:not([data-vault-scanned])");
        links.forEach(link => {
            link.setAttribute('data-vault-scanned', 'true');
            if (cachedSavedUrls!.has(link.href)) {
                addHeartIndicator(link as HTMLElement);
            }
        });
    } catch (e) {
        console.error(`${LOG_PREFIX} Highlight failure:`, e);
    }
}

/**
 * Industrial Notification System (Modernized)
 */
const activeNotifications = new Map<string, HTMLElement>();
const MAX_CONCURRENT_NOTIFICATIONS = 5;

function showVaultNotification(type: 'success' | 'removed' | 'error' | 'processing', message: string, id?: string, targetElement?: HTMLElement | null) {
    const portalId = id || `vault-notification-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    
    // If we have an existing notification with this ID (e.g. updating processing -> success), reuse it
    let el = activeNotifications.get(portalId);
    const isUpdate = !!el;

    if (!el) {
        // Enforce maximum concurrent notifications
        if (activeNotifications.size >= MAX_CONCURRENT_NOTIFICATIONS) {
            const result = activeNotifications.keys().next();
            const oldestKey = result.value;
            if (oldestKey !== undefined) {
                const oldestEl = activeNotifications.get(oldestKey);
                if (oldestEl) {
                    oldestEl.remove();
                    activeNotifications.delete(oldestKey);
                }
            }
        }
        el = document.createElement("div");
        el.id = portalId;
        activeNotifications.set(portalId, el);
        document.body.appendChild(el);
    }
    
    // Icon Mapping
    const iconMap: Record<string, string> = {
        success: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" style="width: 18px; height: 18px; color: #10b981; margin-right: 8px;"><polyline points="20 6 9 17 4 12"></polyline></svg>`,
        removed: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" style="width: 18px; height: 18px; color: #f97316; margin-right: 8px;"><path d="M19 12H5"></path></svg>`,
        error: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" style="width: 18px; height: 18px; color: #ef4444; margin-right: 8px;"><circle cx="12" cy="12" r="10"></circle><line x1="15" y1="9" x2="9" y2="15"></line><line x1="9" y1="9" x2="15" y2="15"></line></svg>`,
        processing: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" style="width: 18px; height: 18px; color: #3b82f6; margin-right: 8px; animation: vault-spin 1s linear infinite;"><style>@keyframes vault-spin { 100% { transform: rotate(360deg); } }</style><path d="M21 12a9 9 0 1 1-6.219-8.56"></path></svg>`
    };

    const container = document.createElement("div");
    container.style.display = "flex";
    container.style.alignItems = "center";

    // Parse safely with text/html to properly handle SVG namespace
    const parser = new DOMParser();
    const doc = parser.parseFromString(iconMap[type] || iconMap.error, "text/html");
    const svgNode = doc.body.firstElementChild;
    if (svgNode) {
        container.appendChild(svgNode);
    }

    const messageSpan = document.createElement("span");
    messageSpan.className = "vault-notification-message";
    messageSpan.style.flex = "1";
    messageSpan.textContent = message.toUpperCase();
    container.appendChild(messageSpan);

    // Replace children to mimic innerHTML clearing behavior
    el.replaceChildren(container);

    const themeMap: Record<string, { bg: string, border: string }> = {
        success: { bg: "#10b981", border: "#059669" },
        removed: { bg: "#f97316", border: "#ea580c" },
        error: { bg: "#ef4444", border: "#dc2626" },
        processing: { bg: "#3b82f6", border: "#2563eb" }
    };

    const theme = themeMap[type] || themeMap.error;

    // Calculate vertical offset based on position in map
    const entries = [...activeNotifications.entries()];
    const index = entries.findIndex(([id]) => id === portalId);
    
    // Fallback if not found yet (newly created)
    const renderIndex = index === -1 ? activeNotifications.size - 1 : index;
    const bottomOffset = 24 + (renderIndex * NOTIFICATION_CONFIG.STACK_OFFSET);

    Object.assign(el.style, {
        position: "fixed",
        bottom: `${bottomOffset}px`,
        right: "24px",
        padding: "14px 24px",
        height: "50px",
        boxSizing: "border-box",
        borderRadius: "4px",
        borderLeft: `4px solid ${theme.border}`,
        backgroundColor: "rgba(11, 15, 25, 0.98)",
        color: "white",
        fontSize: "12px",
        fontWeight: "800",
        letterSpacing: "0.5px",
        fontFamily: "'Inter', system-ui, -apple-system, sans-serif",
        boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.5), 0 10px 10px -5px rgba(0, 0, 0, 0.4)",
        zIndex: NOTIFICATION_CONFIG.Z_INDEX.toString(),
        transition: "all 0.5s cubic-bezier(0.19, 1, 0.22, 1)",
        opacity: isUpdate ? "1" : "0",
        transform: isUpdate ? "translateX(0)" : "translateX(100%)",
        pointerEvents: "none",
        backdropFilter: "blur(12px)"
    });

    if (!isUpdate) {
        requestAnimationFrame(() => {
            if (el) {
                el.style.opacity = "1";
                el.style.transform = "translateX(0)";
            }
        });
    }

    // Auto-remove unless it's processing
    if (type !== 'processing') {
        setTimeout(() => {
            if (activeNotifications.has(portalId)) {
                const currentEl = activeNotifications.get(portalId);
                if (currentEl) {
                    currentEl.style.opacity = "0";
                    currentEl.style.transform = "translateX(100%)";
                    setTimeout(() => {
                        currentEl.remove();
                        activeNotifications.delete(portalId);
                        // Shift others down
                        updateNotificationOffsets();
                    }, 500);
                }
            }
        }, NOTIFICATION_CONFIG.DURATION);
    }

    // Contextual indicator updates
    const resolvedTarget = targetElement ?? (portalId?.startsWith('capture-') ? null : (lastHoveredElement?.closest("a") as HTMLElement || lastHoveredElement));
    if (type === 'success' && resolvedTarget) addHeartIndicator(resolvedTarget);
    if (type === 'removed' && resolvedTarget) {
        const heart = resolvedTarget.querySelector(".vault-heart-indicator");
        if (heart) heart.remove();
    }
}

function updateNotificationOffsets() {
    [...activeNotifications.entries()].forEach(([id, el], index) => {
        const bottomOffset = 24 + (index * NOTIFICATION_CONFIG.STACK_OFFSET);
        el.style.bottom = `${bottomOffset}px`;
    });
}

/** Longest edge of a captured frame. The thumbnail is stored inline on the record. */
const MAX_FRAME_EDGE = 480;

function captureVideoFrame(video: HTMLVideoElement): string | null {
    try {
        if (video.readyState < 2) return null; // no decoded frame yet
        const w = video.videoWidth || 640;
        const h = video.videoHeight || 360;
        const scale = Math.min(1, MAX_FRAME_EDGE / Math.max(w, h));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(w * scale);
        canvas.height = Math.round(h * scale);
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL('image/jpeg', 0.6);
    } catch (e) {
        // Cross-origin video taints the canvas; the background falls back to a tab screenshot.
        debugLog("Failed to capture video frame:", e);
    }
    return null;
}

function scoreUrl(url: string | null | undefined): number {
    if (!url || url.startsWith('javascript:')) return -1;
    
    const lowerUrl = url.toLowerCase();
    let score = 0;

    // 1. Direct Video Files (Highest Priority)
    if (/\.(mp4|webm|mkv|flv|mov|m3u8|ts)(\?|$)/.test(lowerUrl)) {
        score += 1000;
    }

    // 2. Known Video Platforms / Manifests
    if (/(youtube\.com\/watch|youtu\.be|vimeo\.com|tiktok\.com|twitch\.tv)/.test(lowerUrl)) {
        score += 500;
    }

    // 3. URLs with Media Indicators in the path
    if (/(video|player|embed|watch|clip|media|vod)/.test(lowerUrl)) {
        score += 200;
    }

    // 4. Query string parameters indicating media
    if (lowerUrl.includes('?v=') || lowerUrl.includes('?video=')) {
        score += 100;
    }

    return score;
}

function extractSurroundingMetadata(element: HTMLElement | null) {
    let title = "";
    let author = "";
    let duration = 0; // Initialize duration to 0
    
    if (!element) return { title, author, duration };

    title = element.getAttribute('aria-label') || element.getAttribute('title') || element.closest('a')?.getAttribute('aria-label') || "";

    if (!title && element.tagName.toLowerCase() === 'img') {
        title = (element as HTMLImageElement).alt;
    }

    const container = element.closest('article, .video-card, .grid-item, li, div[class*="item"], div[class*="card"]') || document.body;
    
    if (!title) {
        const titleEl = container.querySelector('h1, h2, h3, h4, .title, [class*="title"], [id*="title"]');
        if (titleEl) title = titleEl.textContent?.trim().replace(/\s+/g, ' ') || "";
    }

    const authorEl = container.querySelector('.author, .channel, [class*="user"], [class*="author"], [id*="channel"]');
    if (authorEl) author = authorEl.textContent?.trim().replace(/\s+/g, ' ') || "";

    if (!title) {
        title = element.closest('a')?.textContent?.trim().replace(/\s+/g, ' ') || "";
    }

    // --- NEW DURATION EXTRACTION LOGIC ---
    // Matches patterns like 12:34, 1:05:20, [12:34], (12:34)
    const timeRegex = /(?:^|\s|\[|\()(\d{1,2}:\d{2}(?::\d{2})?)(?:\]|\)|\s|$)/;
    const timeMatch = title.match(timeRegex);
    
    if (timeMatch) {
        const timeStr = timeMatch[1];
        
        // Scrub the timestamp from the title
        title = title.replace(timeMatch[0], ' ').trim();
        // Clean up any remaining hanging brackets like "[] My Video" -> "My Video"
        title = title.replace(/^[\(\)\[\]]\s*/, ''); 

        // Convert MM:SS or HH:MM:SS to raw seconds
        const parts = timeStr.split(':').map(Number);
        if (parts.length === 3) {
            duration = (parts[0] * 3600) + (parts[1] * 60) + parts[2];
        } else if (parts.length === 2) {
            duration = (parts[0] * 60) + parts[1];
        }
    }

    return { title, author, duration };
}

function stripHash(url: string): string {
    const i = url.indexOf('#');
    return i === -1 ? url : url.slice(0, i);
}

/**
 * A link worth saving instead of the page itself: real http(s), and not just
 * this page again (an in-page "#" anchor, a sort toggle pointing back here...).
 */
function isUsefulHref(href: string | null | undefined): href is string {
    if (!href) return false;
    if (!/^https?:/i.test(href)) return false;
    return stripHash(href) !== stripHash(window.location.href);
}

function anchorHref(el: Element | null | undefined): string | null {
    const a = el?.closest?.('a[href]') as HTMLAnchorElement | null | undefined;
    return a && isUsefulHref(a.href) ? a.href : null;
}

/** Sites that open the video from a click handler keep the target in a data attribute. */
function dataHref(el: Element | null | undefined): string | null {
    const host = el?.closest?.('[data-href], [data-url], [data-link], [data-video-url]');
    if (!host) return null;
    const raw = host.getAttribute('data-href') || host.getAttribute('data-url')
        || host.getAttribute('data-link') || host.getAttribute('data-video-url');
    if (!raw) return null;
    try {
        const abs = new URL(raw, window.location.href).href;
        return isUsefulHref(abs) ? abs : null;
    } catch {
        return null;
    }
}

function imageSrc(img: HTMLImageElement | null | undefined): string | null {
    if (!img) return null;
    const src = img.currentSrc || img.src || img.getAttribute('data-src') || img.getAttribute('data-original') || '';
    return src && !src.startsWith('data:image/gif') ? src : null;
}

/**
 * Walk up from the hovered element to the smallest ancestor that looks like a
 * video card: one holding a useful link. Stops before reaching a container
 * much larger than the hovered thing (a whole grid or the page), where the
 * "nearest link" would be an arbitrary neighbour.
 */
function findCard(element: HTMLElement): { card: HTMLElement; href: string } | null {
    const startRect = element.getBoundingClientRect();
    const startArea = Math.max(1, startRect.width * startRect.height);
    const viewportArea = window.innerWidth * window.innerHeight;

    let node: HTMLElement | null = element;
    for (let depth = 0; node && node !== document.body && depth < 8; depth++, node = node?.parentElement ?? null) {
        const rect = node.getBoundingClientRect();
        const area = rect.width * rect.height;
        if (depth > 0 && (area > startArea * 12 || area > viewportArea * 0.6)) break;

        const anchors = [...node.querySelectorAll<HTMLAnchorElement>('a[href]')].filter(a => isUsefulHref(a.href));
        if (anchors.length === 0) continue;

        // Several links in one card (title, thumbnail, channel...): the one that
        // wraps the picture is the video; otherwise the best-looking URL, then
        // the href repeated most often (title and thumb usually share it).
        const counts = new Map<string, number>();
        anchors.forEach(a => counts.set(a.href, (counts.get(a.href) || 0) + 1));
        const best = anchors.sort((x, y) => {
            const xm = x.querySelector('img, video, picture') ? 1 : 0;
            const ym = y.querySelector('img, video, picture') ? 1 : 0;
            if (xm !== ym) return ym - xm;
            const ds = scoreUrl(y.href) - scoreUrl(x.href);
            if (ds !== 0) return ds;
            return (counts.get(y.href) || 0) - (counts.get(x.href) || 0);
        })[0];
        return { card: node, href: best.href };
    }
    return null;
}

/**
 * The smallest ancestor of the link's element that holds a picture, without
 * climbing into a neighbouring card (one that links somewhere else).
 */
function thumbScopeFor(host: Element, url: string): Element {
    let node: Element | null = host;
    for (let depth = 0; node && node !== document.body && depth < 6; depth++, node = node.parentElement) {
        const foreign = [...node.querySelectorAll<HTMLAnchorElement>('a[href]')]
            .some(a => isUsefulHref(a.href) && a.href !== url && a.querySelector('img, video, picture'));
        if (foreign) break;
        if (node.querySelector('img, video')) return node;
    }
    return host;
}

function getBestTarget(element: HTMLElement | null): TargetPayload & { element: HTMLElement | null } {
    const result: TargetPayload & { element: HTMLElement | null } = {
        url: window.location.href,
        isDirectVideo: false,
        fallbackThumbnail: null as string | null,
        element: element,
        localMeta: extractSurroundingMetadata(element)
    };

    if (!element) return result;

    // Everything under the pointer, top-most first. Hover previews and overlay
    // divs often sit above the card's <a>, so the hovered element alone has no
    // link even though one is right underneath it.
    const stack: Element[] = lastPointerX >= 0
        ? document.elementsFromPoint(lastPointerX, lastPointerY).slice(0, 12)
        : [];
    if (!stack.includes(element)) stack.unshift(element);

    let url: string | null = null;
    let host: Element | null = null;
    for (const el of stack) {
        url = anchorHref(el) || dataHref(el);
        if (url) { host = el; break; }
    }
    let card: { card: HTMLElement; href: string } | null = null;
    if (!url) {
        card = findCard(element);
        if (card) url = card.href;
    }

    // Thumbnail: a still from a playing (non-preview) video, else the card's image.
    const scope: Element = card?.card || (host && url ? thumbScopeFor(host, url) : null) || element;
    const video = (element.closest('video') || scope.querySelector('video')) as HTMLVideoElement | null;
    const videoSrc = video ? (video.currentSrc || video.src || video.querySelector('source')?.src || '') : '';
    const isPreviewClip = !!videoSrc && looksLikePreviewMedia(videoSrc);

    const img = element.tagName.toLowerCase() === 'img'
        ? element as HTMLImageElement
        : (scope.querySelector('img') as HTMLImageElement | null);
    // Prefer the static image over a frame of a hover clip: the clip frame is
    // whatever moment the hover happened to be on.
    result.fallbackThumbnail = (!isPreviewClip && video ? captureVideoFrame(video) : null) || imageSrc(img)
        || (video ? captureVideoFrame(video) : null);

    if (url) {
        result.url = url;
        result.isDirectVideo = scoreUrl(url) >= 1000;
        if (card?.card && !result.localMeta.title) {
            result.localMeta = extractSurroundingMetadata(card.card);
        }
        return result;
    }

    // No link anywhere: the video playing on this page. A hover clip is not the
    // video, so it never stands in for one.
    if (video && videoSrc && !videoSrc.startsWith('blob:') && !isPreviewClip) {
        result.url = videoSrc;
        result.isDirectVideo = true;
        result.sourcePageUrl = window.location.href;
    }
    return result;
}

let lastCaptureAt = 0;

function startCaptureFlow() {
    // Alt+X reaches us twice when both the page listener and the extension
    // command fire for the same keypress; one capture is enough.
    const now = Date.now();
    if (now - lastCaptureAt < 800) return;
    lastCaptureAt = now;

    const target = getBestTarget(lastHoveredElement);
    debugLog("startCaptureFlow: target", target.url, "direct:", target.isDirectVideo);

    // Optimistic notification: once a candidate link is locked in, the chance
    // of a fatal pipeline failure is low. If the pipeline genuinely fails later,
    // attemptExtraction surfaces a separate error toast.
    const titleHint = (target.localMeta.title?.substring(0, 28))
        || target.url.split('/').pop()?.substring(0, 28)
        || 'Item';

    // Pass the explicitly resolved element to avoid asynchronous displacement
    const targetElement = target.element?.closest("a") as HTMLElement || target.element;
    showVaultNotification('success', `Added to Vault: ${titleHint}`, undefined, targetElement as HTMLElement);

    void attemptExtraction(target);
}

export interface TargetPayload {
    url: string;
    isDirectVideo: boolean;
    fallbackThumbnail: string | null;
    element?: HTMLElement | null;
    /** Set when `url` is this page's own media file: where a refresh must go. */
    sourcePageUrl?: string;
    localMeta: {
        title: string;
        author: string;
        duration?: number;
    };
}

type CaptureResponse = { success?: boolean; message?: string };

function attemptExtraction(target: TargetPayload): Promise<CaptureResponse> {
    const isLocalCapture = target.url === window.location.href || target.isDirectVideo;
    const safeHostname = getSafeHostname(target.url);

    const metaDataPayload = isLocalCapture ? {
        title: document.title || target.localMeta.title || target.url.split('/').pop() || "Captured Media",
        author: document.querySelector('meta[name="author"]')?.getAttribute("content") || target.localMeta.author || window.location.hostname,
        duration: target.localMeta.duration || 0,
        tags: Array.from(document.querySelectorAll('meta[property="video:tag"]'), (m: Element) => m.getAttribute("content") || ""),
        date: new Date().toISOString()
    } : {
        title: target.localMeta.title || target.url.split('/').pop() || "Captured Link",
        author: target.localMeta.author || safeHostname,
        duration: target.localMeta.duration || 0,
        tags: [] as string[],
        date: new Date().toISOString()
    };

    const payload = {
        url: target.url,
        // Origin URL = page the user fired Alt+X from. The decision tree
        // distinguishes "scraper tab landed on the same page" (1b — duplicate)
        // from "landed somewhere new". It is also what a refresh goes back to
        // when `url` is itself a signed media file.
        originUrl: window.location.href,
        originTitle: document.title || '',
        thumbnail: target.fallbackThumbnail || "",
        ...(target.sourcePageUrl ? { sourcePageUrl: target.sourcePageUrl } : {}),
        ...metaDataPayload
    };

    debugLog("attemptExtraction: sending process_capture for", payload.url);

    return browser.runtime.sendMessage({
        action: "process_capture",
        data: payload
    }).then((res: unknown) => {
        const response = res as CaptureResponse | undefined;
        // The optimistic success toast was already shown by startCaptureFlow.
        // Only surface a NEW error toast on actual failure — and only if it's
        // not the harmless "already saved" duplicate path.
        if (!response) {
            showVaultNotification('error', 'Capture failed: background unavailable');
            return { success: false, message: 'Extension background offline' };
        }
        if (response.success) {
            void refreshSavedUrls();
        } else if (response.message && !/already in vault|already being captured/i.test(response.message)) {
            showVaultNotification('error', `Capture failed: ${response.message}`);
        }
        return { success: response.success, message: response.message };
    }).catch((e: Error) => {
        console.error(`${LOG_PREFIX} attemptExtraction: Message passing error:`, e);
        showVaultNotification('error', 'Capture failed: connection lost');
        // SECURITY: Do not leak internal error messages
        return { success: false, message: 'Connection to Vault lost' };
    });
}

browser.runtime.onMessage.addListener((request: any, sender: any) => {
    if (request.action === "ping") return Promise.resolve(true);

    if (request.action === "extract_video") {
        const target = getBestTarget(lastHoveredElement);
        return attemptExtraction(target);
    }

    if (request.action === "capture_failed") {
        // Background reports a fatal capture failure. Surface as error toast so
        // the user knows the optimistic success was wrong.
        showVaultNotification('error', `Capture failed: ${request.message || 'unknown error'}`);
        return Promise.resolve(true);
    }

    if (request.type === "capture-video" || request.action === "capture-video") {
        startCaptureFlow();
        return Promise.resolve(true);
    }
    return undefined;
});

// Test bridge: gated by the ?__vaultTest=1 URL marker that the Playwright fixture sets.
// Allows the test page (main world) to talk to the extension via window.postMessage.
// Inert on every other page — does not run unless the marker is present.
if (location.search.includes('__vaultTest=1')) {
    window.addEventListener('message', async (event) => {
        if (event.source !== window) return;
        const msg = event.data;
        if (!msg || msg.__vaultTest !== 'request' || typeof msg.id !== 'string') return;
        const reply = (payload: any, error?: string) => {
            window.postMessage({ __vaultTest: 'response', id: msg.id, payload, error }, '*');
        };
        try {
            switch (msg.action) {
                case 'storage.get': {
                    const result = await browser.storage.local.get(msg.key);
                    reply(result[msg.key]);
                    break;
                }
                case 'storage.set': {
                    await browser.storage.local.set({ [msg.key]: msg.value });
                    reply(true);
                    break;
                }
                case 'runtime.send': {
                    const res = await browser.runtime.sendMessage(msg.payload);
                    reply(res);
                    break;
                }
                case 'runtime.getURL': {
                    reply(browser.runtime.getURL(msg.path || ''));
                    break;
                }
                case 'tabs.query': {
                    const tabs = await browser.tabs.query(msg.query || {});
                    reply(tabs.map(t => ({ id: t.id, url: t.url, active: t.active })));
                    break;
                }
                default:
                    reply(null, `unknown action: ${msg.action}`);
            }
        } catch (e: any) {
            console.error(`${LOG_PREFIX} Test bridge error:`, e);
            // SECURITY: Do not leak internal error messages
            reply(null, 'An error occurred during test bridge action');
        }
    });
    console.log(`${LOG_PREFIX} Test bridge active.`);
}

const observer = new MutationObserver(() => {
    if (mutationTimeout) clearTimeout(mutationTimeout);
    mutationTimeout = setTimeout(() => {
        mutationTimeout = null;
        highlightVaultItems();
    }, 1200);
});

document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void refreshSavedUrls();
});

if (document.body) {
    void refreshSavedUrls();
} else {
    window.addEventListener("DOMContentLoaded", () => { void refreshSavedUrls(); }, { once: true });
}
