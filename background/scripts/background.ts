import browser from 'webextension-polyfill';
import {
    base64ToBytes,
    bytesToBase64,
    ensureSavedUrlIndex,
    getBackupSettings,
    getSavedVideos,
    recordBackupResult,
    saveBackupSettings,
    saveVideos
} from '../../src/lib/storage-vault';
import { deletePreview, clearPreviews as dbClearPreviews } from '../../src/lib/dexie-store';
import { generatePreview } from '../../src/lib/preview-generator';
import { isExpiringMediaUrl, isSafeLinkReplacement, isSweepDue, refreshTargetFor, selectRefreshCandidates } from '../../src/lib/stale-links';
import { isInterceptableDirectVideoUrl, isInterceptableStreamUrl, pickBetterMediaCandidate } from '../../src/lib/media-url-ranker';
import { canExtractDirectVideoInPlace, extractDirectVideo } from '../../src/lib/direct-video-extract';
import {
    savePreviewBlob,
    getPreviewBlob,
    setupVault as runtimeSetupVault,
    unlockVault as runtimeUnlockVault,
    lockVault as runtimeLockVault,
    vaultStatus,
    destroyVault,
    isVaultUnlocked,
} from '../../src/lib/vault-runtime';
import { DAILY_BACKUP_ALARM, downloadFullVaultBackup } from '../../src/lib/backup-vault';
import { STORAGE_KEYS } from '../../src/lib/constants';

class DebugLogger {
    private logs: string[] = [];

    private formatArg(arg: any): string {
        if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
        if (typeof arg === 'bigint') return arg.toString();
        if (typeof arg !== 'object' || arg === null) return String(arg);
        try {
            return JSON.stringify(arg);
        } catch {
            return Object.prototype.toString.call(arg);
        }
    }
    
    log(msg: string, ...args: any) {
        const line = `[${new Date().toISOString()}] [VaultAuth-Debug] ${msg} ${args.map((a: any) => this.formatArg(a)).join(' ')}`;
        console.log(line);
        this.logs.push(line);
        if (this.logs.length > 500) this.logs.shift();
    }
    
    warn(msg: string, ...args: any) {
        const line = `[${new Date().toISOString()}] [VaultAuth-Warn] ${msg} ${args.map((a: any) => this.formatArg(a)).join(' ')}`;
        console.warn(line);
        this.logs.push(line);
        if (this.logs.length > 500) this.logs.shift();
    }
    
    error(msg: string, ...args: any) {
        const line = `[${new Date().toISOString()}] [VaultAuth-Error] ${msg} ${args.map((a: any) => this.formatArg(a)).join(' ')}`;
        console.error(line);
        this.logs.push(line);
        if (this.logs.length > 500) this.logs.shift();
    }

    async downloadLogFile() {
        const blob = new Blob([this.logs.join('\n')], { type: 'text/plain' });
        const objUrl = URL.createObjectURL(blob);
        await browser.downloads.download({ url: objUrl, filename: `vault_central_debug_${Date.now()}.log` });
        URL.revokeObjectURL(objUrl);
    }
}
const logger = new DebugLogger();

function getNextDailyBackupTime(): number {
    const next = new Date();
    next.setHours(3, 0, 0, 0);
    if (next.getTime() <= Date.now()) {
        next.setDate(next.getDate() + 1);
    }
    return next.getTime();
}

async function scheduleDailyBackupAlarm() {
    const settings = await getBackupSettings();
    await browser.alarms.clear(DAILY_BACKUP_ALARM);
    if (!settings.enabled) {
        logger.log("[backup] Daily backup disabled. Alarm cleared.");
        return;
    }

    await browser.alarms.create(DAILY_BACKUP_ALARM, {
        when: getNextDailyBackupTime(),
        periodInMinutes: 1440
    });
    logger.log("[backup] Daily backup alarm scheduled.");
}

async function runAutomaticBackup() {
    const settings = await getBackupSettings();
    if (!settings.enabled) return;

    try {
        const result = await downloadFullVaultBackup('automatic');
        logger.log("[backup] Automatic backup complete:", result);
    } catch (err) {
        logger.error("[backup] Automatic backup failed:", err);
        // Avoid leaking internal error details to persisted state. Real error
        // already in the debug log above.
        await recordBackupResult('error', 'Backup operation failed');
    }
}

export interface ExtractionResult {
    src: string | null;
    metadata: {
        title: string;
        thumbnail: string; // Static image fallback (og:image or tab screenshot)
        previewPayload?: string; // JSON frame sequence or WebM data URL
        duration: number;
        author: string;
        views: string;
        tags: string[];
        likes: string;
        date: string;
    };
}


interface ExtractionContext {
    originUrl?: string;
    originTitle?: string;
    originTabId?: number;
    originWindowId?: number;
    /**
     * Refreshing a dead link only needs a working URL. Sampling frames again
     * means downloading the whole video and redoing work whose result is already
     * stored and still valid, so link-only skips it.
     */
    linkOnly?: boolean;
}

/**
 * Push the scraper window out of the user's way and put focus back where it was.
 *
 * Firefox will not create an unfocused popup reliably (anti-popup heuristics), so
 * the window is created focused and demoted immediately: minimised, then focus
 * returned to the origin if the caller named one, otherwise to whichever normal
 * window was last focused.
 */
async function restoreFocusAfterScraper(ctx: ExtractionContext, scraperWindowId: number | undefined): Promise<void> {
    if (scraperWindowId !== undefined) {
        try { await browser.windows.update(scraperWindowId, { state: 'minimized', focused: false }); } catch { /* best effort */ }
    }
    if (ctx.originWindowId !== undefined) {
        try { await browser.windows.update(ctx.originWindowId, { focused: true }); } catch { /* best effort */ }
    } else {
        try {
            const wins = await browser.windows.getAll({ windowTypes: ['normal'] as any });
            const target = wins.find(w => w.id !== scraperWindowId);
            if (target?.id !== undefined) await browser.windows.update(target.id, { focused: true });
        } catch { /* best effort */ }
    }
    if (ctx.originTabId !== undefined) {
        try { await browser.tabs.update(ctx.originTabId, { active: true }); } catch { /* best effort */ }
    }
}

async function doTabExtraction(targetUrl: string, ctx: ExtractionContext = {}): Promise<ExtractionResult | null> {
    logger.log("[doTabExtraction] Starting extraction for:", targetUrl, "| origin:", ctx.originUrl, "| originTitle:", ctx.originTitle);

    let scraperTabId: number | undefined = undefined;
    let webRequestListener: ((details: browser.WebRequest.OnBeforeRequestDetailsType) => void) | null = null;
    let tabUpdateListener: ((tabId: number, info: browser.Tabs.OnUpdatedChangeInfoType) => void) | null = null;
    let globalTimeoutId: ReturnType<typeof setTimeout> | null = null;
    let scraperWindowId: number | undefined = undefined;
    let scraperMessageListener: ((message: any, sender: browser.Runtime.MessageSender) => void) | null = null;

    const isDirectVideo = /\.(mp4|webm|flv|mkv|mov|m4v|avi)(\?|$)/.test(targetUrl.toLowerCase());

    /**
     * A direct media URL has nothing to scrape — the URL is the source, and all
     * that remains is loading it and sampling frames. That only ever needed a
     * scraper *window* because the work lived in scraper-player.html; the page is
     * ours, so no framing restriction forces it out of process. Where this
     * context has a DOM (Firefox's event page), do it here and skip the window
     * entirely, which is what makes stale-link refreshes silent.
     *
     * Site pages still need a real window: they set X-Frame-Options /
     * frame-ancestors, and Firefox offers extensions no hidden window.
     */
    if (isDirectVideo && ctx.linkOnly) {
        // The URL *is* the source; there is nothing to re-derive and no reason to
        // fetch the media again.
        logger.log("[doTabExtraction] Direct media URL in link-only mode; returning as-is.");
        return { src: targetUrl, metadata: { title: ctx.originTitle || '', thumbnail: '', duration: 0, author: '', views: '', tags: [], likes: '', date: '' } };
    }

    if (isDirectVideo && canExtractDirectVideoInPlace()) {
        logger.log("[doTabExtraction] Direct media URL; extracting in place (no window).");
        try {
            const result = await extractDirectVideo(targetUrl, ctx.originTitle || 'Captured Media');
            logger.log("[doTabExtraction] In-place extraction succeeded for:", targetUrl);
            return result;
        } catch (err) {
            // Fall through to the windowed path rather than failing the capture:
            // a source that resists a background fetch may still work in a page.
            logger.warn("[doTabExtraction] In-place extraction failed; falling back to a scraper window.", err);
        }
    }

    const finalUrl = isDirectVideo
        ? browser.runtime.getURL('scraper-player.html') + "?src=" + encodeURIComponent(targetUrl) + "&originTitle=" + encodeURIComponent(ctx.originTitle || '')
        : targetUrl;

    return new Promise(async (resolve) => {
        let isResolved = false;
        let latestM3u8: string | null = null;
        let injectionStarted = false;

        const defaultMetadata = { title: "", thumbnail: "", duration: 0, author: "", views: "", tags: [], likes: "", date: "" };
        logger.log("[doTabExtraction] defaultMetadata initialized (thumbnail will be empty unless scraped)");

        const cleanup = async (result: ExtractionResult | null, reason: string) => {
            if (isResolved) return;
            isResolved = true;

            logger.log(`[doTabExtraction] Cleanup triggered. Reason: ${reason}. TabID: ${scraperTabId}. Result src: ${result?.src ?? 'null'}. Thumbnail present: ${!!result?.metadata?.thumbnail}, thumbnail length: ${result?.metadata?.thumbnail?.length ?? 0}`);
            if (globalTimeoutId) clearTimeout(globalTimeoutId);

            if (webRequestListener && browser.webRequest) {
                try {
                    browser.webRequest.onBeforeRequest.removeListener(webRequestListener);
                } catch (e) {
                    logger.warn("Error removing webRequest listener:", e);
                }
            }

            if (tabUpdateListener) {
                try {
                    browser.tabs.onUpdated.removeListener(tabUpdateListener);
                } catch (e) {
                    logger.warn("[doTabExtraction] Error removing tabUpdateListener:", e);
                }
            }

            if (scraperMessageListener) {
                try {
                    browser.runtime.onMessage.removeListener(scraperMessageListener);
                } catch (e) {}
            }

            if (scraperWindowId !== undefined) {
                try {
                    await browser.windows.remove(scraperWindowId);
                } catch (e) {
                    logger.warn("[doTabExtraction] Error closing scraper window:", e);
                }
            } else if (scraperTabId !== undefined) {
                try {
                    await browser.tabs.remove(scraperTabId);
                } catch (e) {
                    logger.warn("[doTabExtraction] Error closing scraper tab:", e);
                }
            }

            resolve(result);
        };

        const injectMocks = async (tabId: number) => {
            logger.log("[doTabExtraction] Injecting faked focus/visibility mocks in tabId:", tabId);
            try {
                await browser.scripting.executeScript({
                    target: { tabId },
                    world: 'MAIN',
                    func: () => {
                        Object.defineProperty(document, 'visibilityState', {
                            value: 'visible',
                            writable: false,
                            configurable: true
                        });
                        Object.defineProperty(document, 'hidden', {
                            value: false,
                            writable: false,
                            configurable: true
                        });
                        document.hasFocus = () => true;

                        const blockEvent = (e: Event) => {
                            e.stopImmediatePropagation();
                        };
                        window.addEventListener('visibilitychange', blockEvent, true);
                        document.addEventListener('visibilitychange', blockEvent, true);
                        window.addEventListener('blur', blockEvent, true);
                        document.addEventListener('blur', blockEvent, true);
                    }
                });
                logger.log("[doTabExtraction] Faked focus/visibility mocks injected.");
            } catch (err) {
                logger.warn("[doTabExtraction] Faked focus/visibility injection failed:", err);
            }
        };

        try {
            if (isDirectVideo) {
                scraperMessageListener = (message: any, sender: browser.Runtime.MessageSender) => {
                    if (message.action === 'scraper_result' && sender.tab?.id === scraperTabId) {
                        logger.log("[doTabExtraction] Received scraper_result from scraper-player:", message.success);
                        if (message.success) {
                            cleanup(message.result, "Scraper player success");
                        } else {
                            cleanup(null, `Scraper player failed: ${message.error}`);
                        }
                    }
                };
                browser.runtime.onMessage.addListener(scraperMessageListener);
            }

            try {
                // Use a popup window so Firefox actually loads the page. 
                // We create it focused to bypass anti-popup block, then quickly restore focus.
                const scraperWindow = await (browser.windows as any).create({
                    url: finalUrl,
                    type: 'popup',
                    state: 'normal',
                    focused: true,
                    width: 1280,
                    height: 720,
                });
                const scraperTabFromWindow = (scraperWindow as any).tabs?.[0];
                logger.log("[doTabExtraction] Scraper window created (normal popup). windowId:", scraperWindow.id, "tabId:", scraperTabFromWindow?.id);
                
                scraperTabId = scraperTabFromWindow?.id;
                scraperWindowId = scraperWindow.id;

                if (scraperTabId !== undefined && !isDirectVideo) {
                    void injectMocks(scraperTabId);
                }

                // Hand focus straight back. Previously this only ran when the
                // caller supplied an origin window/tab — a link refresh from the
                // dashboard supplies neither, so the scraper popup kept focus and
                // sat in front of the user for the whole extraction.
                await restoreFocusAfterScraper(ctx, scraperWindowId);
            } catch (popupErr) {
                logger.warn("[doTabExtraction] windows.create failed (popup blocker?). Falling back to tabs.create with active:true:", popupErr);
                const scraperTab = await browser.tabs.create({ url: finalUrl, active: true });
                scraperTabId = scraperTab.id;
                logger.log("[doTabExtraction] Scraper tab fallback (active:true) created. tabId:", scraperTabId);
                
                await restoreFocusAfterScraper(ctx, undefined);
            }

            globalTimeoutId = setTimeout(() => {
                logger.warn("[doTabExtraction] Global timeout reached after 30s. latestM3u8:", latestM3u8);
                // Even on hard timeout, return what we got — the pipeline always
                // saves SOMETHING, never errors out (per decision-tree spec #2b3/#2c).
                cleanup(latestM3u8 ? { src: latestM3u8, metadata: defaultMetadata } : null, "Timeout reached");
            }, 30000);

            if (browser.webRequest) {
                webRequestListener = (details) => {
                    if (details.tabId === scraperTabId) {
                        const isStream = isInterceptableStreamUrl(details.url);
                        const isDirectVideo = isInterceptableDirectVideoUrl(details.url);
                        if (isStream || isDirectVideo) {
                            logger.log("[doTabExtraction] Network intercept:", details.url, "| isStream:", isStream, "| isDirectVideo:", isDirectVideo);
                            latestM3u8 = pickBetterMediaCandidate(latestM3u8, details.url, true);
                        }
                    }
                };
                browser.webRequest.onBeforeRequest.addListener(webRequestListener, { urls: ["<all_urls>"], tabId: scraperTabId });
                logger.log("[doTabExtraction] webRequest listener attached for tabId:", scraperTabId);
            } else {
                logger.warn("[doTabExtraction] browser.webRequest is not available - network interception disabled.");
            }

            tabUpdateListener = (tabId: number, info: browser.Tabs.OnUpdatedChangeInfoType) => {
                if (tabId === scraperTabId) {
                    if (info.status === 'loading' && !isDirectVideo) {
                        void injectMocks(tabId);
                    }
                    if (info.status === 'complete') {
                        logger.log("[doTabExtraction] Scraper tab loaded (status=complete) via onUpdated.");
                        browser.tabs.onUpdated.removeListener(tabUpdateListener!);
                        tabUpdateListener = null;
                        if (isDirectVideo) {
                            logger.log("[doTabExtraction] Direct video loaded in scraper-player. Waiting for scraper_result...");
                        } else {
                            logger.log("[doTabExtraction] Injecting content extraction script...");
                            injectScript();
                        }
                    }
                }
            };
            browser.tabs.onUpdated.addListener(tabUpdateListener);

            browser.tabs.get(scraperTabId!).then(tab => {
                if (tab.status === 'complete') {
                    logger.log("[doTabExtraction] Tab was already 'complete' before listener attached (cache hit).");
                    if (tabUpdateListener) {
                        browser.tabs.onUpdated.removeListener(tabUpdateListener);
                        tabUpdateListener = null;
                    }
                    if (isDirectVideo) {
                        logger.log("[doTabExtraction] Direct video already loaded in scraper-player. Waiting for scraper_result...");
                    } else {
                        injectScript();
                    }
                } else {
                    logger.log("[doTabExtraction] Tab status on post-create check:", tab.status, "— waiting for onUpdated...");
                }
            }).catch(e => {
                logger.warn("[doTabExtraction] Could not check post-create tab status:", e);
            });

            const injectScript = async () => {
                if (injectionStarted || isResolved || scraperTabId === undefined) {
                    logger.warn("[doTabExtraction] injectScript called but skipped. injectionStarted:", injectionStarted, "isResolved:", isResolved, "scraperTabId:", scraperTabId);
                    return;
                }
                injectionStarted = true;
                logger.log("[doTabExtraction] Executing injection script in tabId:", scraperTabId);

                try {
                    const results = await browser.scripting.executeScript({
                        target: { tabId: scraperTabId },
                        args: [{ originUrl: ctx.originUrl ?? '', originTitle: ctx.originTitle ?? '', linkOnly: Boolean(ctx.linkOnly) }],
                        func: async (injectedCtx: { originUrl: string; originTitle: string; linkOnly: boolean }) => {
                            const delay = (ms: number) => new Promise(r => setTimeout(r, ms));

                            // Decision-tree #1b detection: did the scraper tab land on the
                            // same page the user fired Alt+X from? When yes, the metadata
                            // we already gathered in the origin tab is canonical and we
                            // just need a video src + preview from this same DOM.
                            const isDuplicateOfOrigin = (() => {
                                if (!injectedCtx.originUrl) return false;
                                try {
                                    const origin = new URL(injectedCtx.originUrl);
                                    const here = new URL(window.location.href);
                                    if (origin.hostname === here.hostname && origin.pathname === here.pathname) return true;
                                } catch { /* fall through */ }
                                if (injectedCtx.originTitle && injectedCtx.originTitle === document.title) return true;
                                return false;
                            })();

                            const captureWebpFramesPreview = async (video: HTMLVideoElement): Promise<string | null> => {
                                return new Promise(async (resolve) => {
                                    try {
                                        const canvas = document.createElement('canvas');
                                        canvas.width = 426;
                                        canvas.height = 240;
                                        const ctx = canvas.getContext('2d');
                                        if (!ctx) return resolve(null);

                                        const duration = (video.duration && !isNaN(video.duration) && video.duration > 0) ? video.duration : 60;
                                        const startOffset = duration * 0.1;
                                        const endOffset = duration * 0.9;
                                        const segmentLength = (endOffset - startOffset) / 9;

                                        video.muted = true;
                                        await video.play().catch(() => {});
                                        video.pause();

                                        const frames: string[] = [];
                                        for (let i = 0; i < 10; i++) {
                                            video.currentTime = startOffset + (i * segmentLength);

                                            // Wait for seeked event or timeout
                                            await new Promise(r => {
                                                let finished = false;
                                                let timeoutId: ReturnType<typeof setTimeout> | null = null;

                                                const done = () => {
                                                    if (finished) return;
                                                    finished = true;
                                                    video.removeEventListener('seeked', seeked);
                                                    if (timeoutId !== null) {
                                                        clearTimeout(timeoutId);
                                                    }
                                                    r(null);
                                                };

                                                const seeked = () => {
                                                    done();
                                                };

                                                video.addEventListener('seeked', seeked);
                                                timeoutId = setTimeout(() => {
                                                    done();
                                                }, 600);
                                            });

                                            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
                                            try {
                                                // Check for tainted canvas and skip flat/blank frames
                                                const { data: pixels } = ctx.getImageData(0, 0, canvas.width, canvas.height);
                                                const stride = 4 * 97;
                                                const r0 = pixels[0], g0 = pixels[1], b0 = pixels[2];
                                                let uniform = true;
                                                for (let p = stride; p < pixels.length; p += stride) {
                                                    if (pixels[p] !== r0 || pixels[p + 1] !== g0 || pixels[p + 2] !== b0) {
                                                        uniform = false;
                                                        break;
                                                    }
                                                }
                                                if (!uniform) {
                                                    const dataUrl = canvas.toDataURL('image/webp', 0.5);
                                                    frames.push(dataUrl);
                                                }
                                            } catch (err) {
                                                console.warn("[VaultCentral] Canvas tainted, CORS block on video source.");
                                            }
                                        }

                                        if (frames.length >= 4) {
                                            const payload = {
                                                isFrames: true,
                                                frames: frames
                                            };
                                            const jsonString = JSON.stringify(payload);
                                            const base64Payload = btoa(unescape(encodeURIComponent(jsonString)));
                                            const dataUrl = "data:application/json;base64," + base64Payload;
                                            resolve(dataUrl);
                                        } else {
                                            resolve(null);
                                        }
                                    } catch (e) {
                                        console.error("[VaultCentral] captureWebpFramesPreview failed:", e);
                                        resolve(null);
                                    }
                                });
                            };

                            // Decision-tree #2b: aggressive ladder for messy pages with no
                            // clear video player. Tiers run in order, stopping early if a
                            // <video> starts producing a non-blob src.
                            const aggressiveTrigger = async () => {
                                const tiers: string[][] = [
                                    // Tier 1: known player libraries' big-play affordances
                                    [
                                        '.jwplayer .jw-icon-display',
                                        '.jwplayer .jw-button-display',
                                        '.video-js .vjs-big-play-button',
                                        '.ytp-large-play-button',
                                        '.plyr__control--overlaid',
                                        '.shaka-play-button',
                                        '.flowplayer .play',
                                    ],
                                    // Tier 2: generic accessible-name play buttons + ARIA roles
                                    [
                                        'button[aria-label*="Play" i]',
                                        'button[title*="Play" i]',
                                        '[role="button"][aria-label*="Play" i]',
                                        '[class*="play-button" i]',
                                        '[class*="play_button" i]',
                                        '[class*="playButton"]',
                                    ],
                                    // Tier 3: hidden-ish embeds that need to materialise
                                    [
                                        'iframe[src*="player" i]',
                                        'iframe[src*="embed" i]',
                                        '[data-video]',
                                        '[data-src*=".m3u8"]',
                                    ],
                                    // Tier 4: blunt force — any <video> regardless
                                    ['video'],
                                ];

                                for (const tier of tiers) {
                                    let triggeredAny = false;
                                    for (const selector of tier) {
                                        try {
                                            const elements = document.querySelectorAll(selector);
                                            for (const el of [...elements]) {
                                                if (el instanceof HTMLVideoElement) {
                                                    el.muted = true;
                                                    el.play().catch(() => {});
                                                    triggeredAny = true;
                                                } else {
                                                    (el as HTMLElement).focus?.();
                                                    (el as HTMLElement).click?.();
                                                    triggeredAny = true;
                                                }
                                                await delay(150);
                                            }
                                        } catch (e) {
                                            console.debug("[VaultCentral] aggressiveTrigger tier failed:", e);
                                        }
                                    }
                                    if (triggeredAny) {
                                        // Give the tier a chance to spin up a real <video> with a non-blob src
                                        await delay(800);
                                        const playing = [...document.querySelectorAll('video')]
                                            .some(v => (v.src && !v.src.startsWith('blob:')) || v.currentSrc && !v.currentSrc.startsWith('blob:'));
                                        if (playing) return;
                                    }
                                }
                            };

                            // Decision-tree #2b2: candidate ladder when several <video>
                            // elements are visible and none is the obvious primary.
                            //   1. Player-library boost (id/class match)
                            //   2. Largest visible by area
                            //   3. Closest to viewport center
                            //   4. Highest URL score (mp4/webm/m3u8 > generic)
                            const scoreMediaUrl = (url: string | null | undefined): number => {
                                if (!url || url.startsWith('javascript:') || url.startsWith('blob:')) return -1;
                                const u = url.toLowerCase();
                                let s = 0;
                                if (/\.(mp4|webm|mkv|flv|mov|m3u8|ts)(\?|$)/.test(u)) s += 1000;
                                if (/(video|player|embed|watch|clip|media|vod)/.test(u)) s += 200;
                                // Tube sites serve a short hover clip next to the real
                                // file; both are .mp4, so without this the clip can win
                                // and the saved link is a few seconds of preview.
                                let path = u;
                                try { path = new URL(url as string).pathname.toLowerCase(); } catch { /* keep full string */ }
                                if (/(preview|trailer|sample|teaser|snippet)/.test(path)) s -= 2000;
                                if (/\/thumbs?\/|\/(seek|sprite|storyboard|timeline)\//.test(path)) s -= 2000;
                                return s;
                            };
                            const distanceToCenter = (rect: DOMRect): number => {
                                const cx = window.innerWidth / 2;
                                const cy = window.innerHeight / 2;
                                return Math.hypot((rect.left + rect.width / 2) - cx, (rect.top + rect.height / 2) - cy);
                            };

                            const findBestVideoAndMeta = async () => {
                                const metadata = { title: document.title, thumbnail: '', previewPayload: '', duration: 0, author: '', views: '', tags: [] as string[], likes: '', date: '' };
                                const getMeta = (prop: string, name: string) => {
                                    const el = document.querySelector(`meta[property="${prop}"], meta[name="${name}"]`);
                                    return el ? (el as HTMLMetaElement).content : '';
                                };
                                metadata.title = getMeta('og:title', 'title') || metadata.title;
                                metadata.thumbnail = getMeta('og:image', 'image') || '';
                                metadata.author = getMeta('og:site_name', 'author');
                                metadata.tags = (getMeta('og:video:tag', 'keywords') || '').split(',').map(s => s.trim()).filter(Boolean);

                                const videos = [...document.querySelectorAll('video')];
                                interface Candidate { el: HTMLVideoElement; src: string | null; area: number; centerDistance: number; urlScore: number; idClassBoost: number; }
                                const candidates: Candidate[] = [];
                                for (const v of videos) {
                                    const rect = v.getBoundingClientRect();
                                    if (rect.width <= 0 || rect.height <= 0) continue;
                                    const idClass = (v.id + ' ' + v.className).toLowerCase();
                                    const idClassBoost = /player|main|primary|hero|video-js|vjs|jwplayer/.test(idClass) ? 1_000_000 : 0;
                                    let src: string | null = null;
                                    if (v.src && !v.src.startsWith('blob:')) src = v.src;
                                    else {
                                        const source = [...v.querySelectorAll('source')].find(s => s.src && !s.src.startsWith('blob:'));
                                        if (source) src = source.src;
                                    }
                                    candidates.push({
                                        el: v,
                                        src,
                                        area: rect.width * rect.height,
                                        centerDistance: distanceToCenter(rect),
                                        urlScore: scoreMediaUrl(src),
                                        idClassBoost,
                                    });
                                }

                                if (candidates.length === 0) return { src: null, metadata };

                                const sorted = [...candidates].sort((a, b) => {
                                    const aReal = a.src !== null && a.urlScore >= 0 ? 1 : 0;
                                    const bReal = b.src !== null && b.urlScore >= 0 ? 1 : 0;
                                    if (bReal !== aReal) return bReal - aReal;
                                    if (b.idClassBoost !== a.idClassBoost) return b.idClassBoost - a.idClassBoost;
                                    if (b.area !== a.area) return b.area - a.area;
                                    if (a.centerDistance !== b.centerDistance) return a.centerDistance - b.centerDistance;
                                    return b.urlScore - a.urlScore;
                                });
                                const best = sorted[0];

                                if (best.el.duration && !isNaN(best.el.duration)) metadata.duration = best.el.duration;
                                if (!injectedCtx.linkOnly) {
                                    const frames = await captureWebpFramesPreview(best.el);
                                    if (frames) metadata.previewPayload = frames;
                                }

                                return { src: best.src, metadata };
                            };

                            // First pass: maybe the page already has the player ready
                            let result = await findBestVideoAndMeta();
                            if (!result.src && !result.metadata.previewPayload && !result.metadata.thumbnail?.startsWith('data:application/json')) {
                                // Decision-tree #2b: messy page — escalate
                                await delay(1500);
                                await aggressiveTrigger();
                                await delay(1500);
                                result = await findBestVideoAndMeta();
                            }

                            // Always-save guarantee (#2b3 / #2c): never throw. Caller handles
                            // null src by saving with originUrl as link.
                            return { ...result, isDuplicateOfOrigin };
                        }
                    });

                    const foundResult = results[0]?.result as ExtractionResult | undefined;
                    logger.log("[doTabExtraction] Injected script result - src:", foundResult?.src ?? 'null', "| thumbnail length:", foundResult?.metadata?.thumbnail?.length ?? 0, "| latestM3u8:", latestM3u8 ?? 'null');

                    if (!ctx.linkOnly && !foundResult?.metadata?.thumbnail && !foundResult?.metadata?.previewPayload && scraperTabId !== undefined) {
                        try {
                            logger.log("[doTabExtraction] No thumbnail from injected script. Attempting captureTab fallback on tabId:", scraperTabId);
                            await browser.tabs.update(scraperTabId, { active: true });
                            await new Promise(r => setTimeout(r, 800));
                            const captureTabFn = (browser.tabs as any).captureTab;
                            const snap = captureTabFn
                                ? await captureTabFn(scraperTabId, { format: "jpeg", quality: 30 })
                                : await browser.tabs.captureVisibleTab(scraperWindowId as number, { format: "jpeg", quality: 30 });
                            if (snap && foundResult) {
                                logger.log("[doTabExtraction] captureTab/captureVisibleTab succeeded. thumbnail length:", snap.length);
                                foundResult.metadata.thumbnail = snap;
                            } else {
                                logger.warn("[doTabExtraction] captureTab/captureVisibleTab returned nothing.");
                            }
                        } catch (e) {
                            logger.warn("[doTabExtraction] Tab screenshot fallback failed:", e);
                        }
                    }

                    const bestSrc = pickBetterMediaCandidate(foundResult?.src, latestM3u8, false);
                    if (bestSrc && foundResult) {
                        logger.log("[doTabExtraction] Resolving with best src:", bestSrc, "| dom:", foundResult.src ?? 'null', "| net:", latestM3u8 ?? 'null');
                        foundResult.src = bestSrc;
                        cleanup(foundResult, bestSrc === latestM3u8 ? "Intercepted network src" : "DOM extraction success");
                    } else if (bestSrc) {
                        logger.log("[doTabExtraction] Resolving with network-only fallback. No DOM src. thumbnail:", !!(foundResult?.metadata?.thumbnail));
                        cleanup({ src: bestSrc, metadata: foundResult?.metadata ?? defaultMetadata }, "Network fallback");
                    } else {
                        logger.warn("[doTabExtraction] No src found. Scheduling 2s timeout fallback.");
                        setTimeout(() => {
                            const fallbackSrc = pickBetterMediaCandidate(foundResult?.src, latestM3u8, false);
                            const payload = fallbackSrc
                                ? { src: fallbackSrc, metadata: foundResult?.metadata ?? defaultMetadata }
                                : (foundResult ?? null);
                            cleanup(payload, "Timeout fallback");
                        }, 2000);
                    }
                } catch (e) {
                    logger.error("[doTabExtraction] Injection threw an error:", e);
                    cleanup(null, "Injection threw an error");
                }
            };
        } catch (e) {
            logger.error("[doTabExtraction] Setup failed:", e);
            cleanup(null, "Setup failed");
        }
    });
}
async function openDashboard() {
    const url = browser.runtime.getURL('dashboard-v2.html');
    const tabs = await browser.tabs.query({});
    const { [STORAGE_KEYS.ACTIVE_TAB_ID]: storedTabId } = await browser.storage.local.get(STORAGE_KEYS.ACTIVE_TAB_ID);

    let dashboardTab = null;
    if (storedTabId) {
        dashboardTab = tabs.find(t => t.id === storedTabId && t.url?.startsWith(url));
    }
    if (!dashboardTab) dashboardTab = tabs.find(t => t.url?.startsWith(url));

    if (dashboardTab && dashboardTab.id) {
        await browser.tabs.update(dashboardTab.id, { active: true });
        if (dashboardTab.windowId) await browser.windows.update(dashboardTab.windowId, { focused: true });
    } else {
        const newTab = await browser.tabs.create({ url, active: true });
        if (newTab.id) await browser.storage.local.set({ [STORAGE_KEYS.ACTIVE_TAB_ID]: newTab.id });
    }
}

/**
 * URLs with a capture in flight. A second Alt+X on the same card, or the page
 * listener and the extension command both firing for one keypress, would
 * otherwise each open a scraper window and download the video for nothing.
 */
const capturesInFlight = new Set<string>();

async function runCapturePipeline(data: any, tabId?: number, windowId?: number): Promise<any> {
    const key = String(data?.url || '');
    if (capturesInFlight.has(key)) {
        logger.log("[runCapturePipeline] Capture already running for:", key);
        return { success: false, message: "Item already being captured" };
    }
    // Check before the expensive part: extraction opens a window and may fetch
    // the whole video, which is wasted work for an item already saved.
    // The URL index is enough to answer this; it only falls back to the full
    // records on a vault whose index has not been built yet.
    const stored: any = await browser.storage.local.get(STORAGE_KEYS.SAVED_URL_INDEX);
    const indexed = stored?.[STORAGE_KEYS.SAVED_URL_INDEX];
    const alreadySaved = Array.isArray(indexed)
        ? indexed.includes(key)
        : (await getSavedVideos(true)).some(v => v.url === key);
    if (alreadySaved) {
        logger.log("[runCapturePipeline] Item already in vault; skipping extraction:", key);
        return { success: false, message: "Item already in vault" };
    }
    capturesInFlight.add(key);
    try {
        return await runCapturePipelineInner(data, tabId, windowId);
    } finally {
        capturesInFlight.delete(key);
    }
}

async function runCapturePipelineInner(data: any, tabId?: number, windowId?: number): Promise<any> {
    logger.log("[runCapturePipeline] Received capture request. url:", data.url, "| thumbnail from content.ts:", !!data.thumbnail, "(len:", data.thumbnail?.length ?? 0, ")");
    try {
        const targetUrl = data.url;
        let finalSrc = data.url;
        let capturedWebmPreviewDataUrl = "";

        if (!data.thumbnail && windowId) {
            try {
                logger.log("[runCapturePipeline] No initial thumbnail. Capturing visible tab screenshot from windowId:", windowId);
                data.thumbnail = await browser.tabs.captureVisibleTab(windowId, { format: "jpeg", quality: 20 });
                logger.log("[runCapturePipeline] captureVisibleTab succeeded. thumbnail length:", data.thumbnail?.length ?? 0);
            } catch (e) {
                logger.warn("[runCapturePipeline] captureVisibleTab failed:", e);
            }
        } else {
            logger.log("[runCapturePipeline] Thumbnail already present from content.ts (len:", data.thumbnail?.length ?? 0, "). Skipping captureVisibleTab.");
        }

        logger.log("[runCapturePipeline] Starting doTabExtraction for:", targetUrl);
        const extracted = await doTabExtraction(targetUrl, {
            originUrl: data.originUrl,
            originTitle: data.originTitle,
            originTabId: tabId,
            originWindowId: windowId
        });
        logger.log("[runCapturePipeline] doTabExtraction returned. src:", extracted?.src ?? 'null', "| scraped thumbnail length:", extracted?.metadata?.thumbnail?.length ?? 0);

        // Decision-tree type assignment:
        //   - extraction returned a media src → type='video'
        //   - no media src found (#2b3, #2c, #3 fall-through) → type='link'
        // The current page URL is still saved either way (always-save guarantee).
        if (extracted && extracted.src) {
            data.type = 'video';
        } else if (!data.type) {
            data.type = 'link';
        }

        if (extracted && extracted.src) {
            finalSrc = extracted.src;
            if (extracted.metadata) {
                const meta = extracted.metadata;
                if (meta.title) { logger.log("[runCapturePipeline] Scraped title:", meta.title); data.title = meta.title; }
                if (meta.author) { logger.log("[runCapturePipeline] Scraped author:", meta.author); data.author = meta.author; }
                if (meta.previewPayload?.startsWith('data:application/json') || meta.previewPayload?.startsWith('data:video')) {
                    logger.log("[runCapturePipeline] Scraped previewPayload present (len:", meta.previewPayload.length, "). Saving it as binary preview.");
                    capturedWebmPreviewDataUrl = meta.previewPayload;
                }
                if (meta.thumbnail?.startsWith('data:application/json') || meta.thumbnail?.startsWith('data:video')) {
                    logger.log("[runCapturePipeline] Scraped preview payload present in thumbnail (len:", meta.thumbnail.length, "). Saving it as binary preview instead of metadata thumbnail.");
                    if (!capturedWebmPreviewDataUrl) capturedWebmPreviewDataUrl = meta.thumbnail;
                } else if (meta.thumbnail) {
                    logger.log("[runCapturePipeline] Scraped static thumbnail present (len:", meta.thumbnail.length, "). Replacing fallback.");
                    data.thumbnail = meta.thumbnail;
                } else {
                    logger.log("[runCapturePipeline] Scraped thumbnail is EMPTY. Preserving existing thumbnail.");
                }
                if (meta.duration) { data.duration = meta.duration; }
                if (meta.views) { data.views = meta.views; }
                if (Array.isArray(meta.tags) && meta.tags.length > 0) { data.tags = meta.tags; }
                if (meta.likes) { data.likes = meta.likes; }
                if (meta.date) { data.date = meta.date; }
            }
        } else {
            logger.warn("[runCapturePipeline] Extraction returned no usable src. Falling back to original URL:", targetUrl);
        }

        data.rawVideoSrc = finalSrc;
        // Only signed links can go stale, so record that now and let the sweep
        // skip everything else rather than re-extracting the whole library.
        data.canExpire = isExpiringMediaUrl(finalSrc);
        logger.log("[runCapturePipeline] Final rawVideoSrc:", data.rawVideoSrc, "| final thumbnail length:", data.thumbnail?.length ?? 0);

        const saved = await getSavedVideos(true);
        logger.log("[runCapturePipeline] Existing vault size:", saved.length);
        if (saved.some(v => v.url === data.url)) {
            logger.warn("[runCapturePipeline] Item already exists in vault. Aborting save. url:", data.url);
            return { success: false, message: "Item already in vault" };
        }
        
        data.timestamp = Date.now(); 

        if (!capturedWebmPreviewDataUrl && (data.thumbnail?.startsWith('data:application/json') || data.thumbnail?.startsWith('data:video'))) {
            capturedWebmPreviewDataUrl = data.thumbnail;
        }
        const hasPreviewPayload = Boolean(capturedWebmPreviewDataUrl);

        // Persist the preview BEFORE dropping the inline thumbnail. If the write
        // fails (locked vault, decode error) the data URL stays on the record so
        // the item still renders and can be recovered later.
        let previewPersisted = false;
        if (hasPreviewPayload) {
            logger.log("[runCapturePipeline] Injected script captured preview payload. Saving to IndexedDB.");
            try {
                const response = await fetch(capturedWebmPreviewDataUrl);
                const blob = await response.blob();
                if (blob.size === 0) {
                    logger.warn("[runCapturePipeline] Captured preview payload decoded to 0 bytes; keeping inline thumbnail.");
                } else {
                    await savePreviewBlob(data.url, blob);
                    previewPersisted = true;
                    logger.log("[runCapturePipeline] Successfully saved injected preview payload to Dexie:", blob.size, "bytes");
                }
            } catch (err) {
                // Vault may be locked — preview will be regenerated on next view
                logger.warn("[runCapturePipeline] Failed to save injected preview payload to Dexie:", err);
            }
        }
        if (previewPersisted && (data.thumbnail?.startsWith('data:application/json') || data.thumbnail?.startsWith('data:video'))) {
            data.thumbnail = "";
        }

        saved.push(data);
        await saveVideos(saved);
        logger.log("[runCapturePipeline] Saved! New vault size:", saved.length);

        if (data.rawVideoSrc && !previewPersisted) {
            logger.log("[runCapturePipeline] Queuing background preview generation for:", data.rawVideoSrc);
            void requestPreviewGeneration({
                previewKey: data.url,
                sourceUrl: data.rawVideoSrc,
            }).catch((e) => {
                logger.warn("[runCapturePipeline] preview generation failed:", e);
            });
        }

        // Callers only need the outcome. Echoing `data` back would ship the
        // inline thumbnail (a data URL) into the page's content script.
        return { success: true };
    } catch (err: any) {
        logger.error("[runCapturePipeline] Unhandled error:", err);
        return { success: false, message: 'Capture pipeline failed' };
    }
}

/**
 * True when this background context can build previews itself.
 *
 * Firefox has no browser.offscreen and does not need one: MV3 background scripts
 * run as an event page with a real DOM, so <video> and <canvas> work right here.
 * The old code treated the missing API as a failure and loaded processor.html
 * into a hidden iframe — an extra document, an extra message hop, and an extra
 * lifecycle to get wrong, all to reach a DOM this context already had.
 */
function canGeneratePreviewsInPlace(): boolean {
    return typeof document !== 'undefined' && typeof HTMLVideoElement !== 'undefined';
}

/**
 * Re-extract expiring media links, at most once per STALE_SWEEP_INTERVAL_MS.
 *
 * Triggered when the dashboard opens, so the work happens while the user is
 * already looking at their library rather than on a timer they cannot see.
 * Only items whose link is signed (canExpire) are visited; static URLs never
 * expire, so re-extracting them would be pure waste.
 *
 * Runs back to back with no pacing delay and no per-sweep cap: the candidate set
 * is already narrow, and the 30-minute gate is what bounds the work. Still
 * strictly sequential — each refresh opens a tab and scrapes a page, and running
 * those concurrently would mean N tabs at once, which is both a request burst and
 * unusable for the user.
 *
 * Caveat worth keeping in view: extraction is not yet invisible. Each item
 * briefly surfaces a scraper window, so a sweep over many items is something the
 * user will notice.
 *
 * Failures are logged and skipped, never retried inside the same sweep.
 */
let staleSweepRunning = false;

async function runStaleLinkSweep(force = false): Promise<{ started: boolean; refreshed: number; checked: number; reason?: string }> {
    if (staleSweepRunning) return { started: false, refreshed: 0, checked: 0, reason: 'already running' };

    const stored: any = await browser.storage.local.get(STORAGE_KEYS.LAST_STALE_SWEEP);
    const lastSweepAt = stored?.[STORAGE_KEYS.LAST_STALE_SWEEP];
    if (!force && !isSweepDue(lastSweepAt)) {
        return { started: false, refreshed: 0, checked: 0, reason: 'not due' };
    }

    staleSweepRunning = true;
    // Stamp up front: a sweep that dies halfway must not cause another attempt
    // on the very next dashboard open.
    await browser.storage.local.set({ [STORAGE_KEYS.LAST_STALE_SWEEP]: Date.now() });

    let refreshed = 0;
    let candidates: any[] = [];
    try {
        const all = await getSavedVideos(true);
        candidates = selectRefreshCandidates(all as any);
        logger.log(`[staleSweep] ${candidates.length} expiring link(s) to refresh (of ${all.length} items).`);

        for (let i = 0; i < candidates.length; i++) {
            const item = candidates[i];
            try {
                const result = await doTabExtraction(refreshTargetFor(item), { linkOnly: true });
                if (!result?.src) {
                    logger.warn('[staleSweep] No fresh src for', item.url);
                    continue;
                }
                const current = await getSavedVideos(true);
                const idx = current.findIndex((v: any) => v.url === item.url);
                if (idx === -1) continue;
                if (!isSafeLinkReplacement((current[idx] as any).rawVideoSrc, result.src)) {
                    logger.warn('[staleSweep] Refusing to replace a working source with a preview clip for', item.url, '->', result.src);
                    continue;
                }
                (current[idx] as any).rawVideoSrc = result.src;
                (current[idx] as any).canExpire = isExpiringMediaUrl(result.src);
                (current[idx] as any).lastLinkRefreshAt = Date.now();
                await saveVideos(current);
                refreshed++;
            } catch (err) {
                logger.warn('[staleSweep] Refresh failed for', item.url, err);
            }
        }
        logger.log(`[staleSweep] Done. Refreshed ${refreshed}/${candidates.length}.`);
    } catch (err) {
        logger.error('[staleSweep] Sweep aborted:', err);
    } finally {
        staleSweepRunning = false;
    }

    return { started: true, refreshed, checked: candidates.length };
}

/**
 * Ask for a preview and store it. Runs generation right here when the context
 * has a DOM (Firefox event page), otherwise delegates to the offscreen document
 * (Chrome service worker).
 */
async function requestPreviewGeneration(data: { previewKey: string; sourceUrl: string; frameCount?: number }): Promise<{ success: boolean; error?: string }> {
    if (!(browser as any).offscreen && canGeneratePreviewsInPlace()) {
        try {
            const { blob, capture, reason } = await generatePreview(data.sourceUrl, data.frameCount);
            if (capture) {
                logger.log(`[requestPreviewGeneration] Capture: ${capture.frames.length}/${capture.attempted} usable (${capture.timedOut} seek timeouts, ${capture.blank} blank, ${capture.tainted} tainted)`);
            }
            if (!blob) {
                logger.warn('[requestPreviewGeneration] No preview stored:', reason);
                return { success: false, error: reason || 'Preview generation returned no blob' };
            }
            await savePreviewBlob(data.previewKey, blob);
            logger.log('[requestPreviewGeneration] Preview stored:', blob.size, 'bytes');
            return { success: true };
        } catch (e: any) {
            logger.error('[requestPreviewGeneration] In-place generation failed:', e);
            return { success: false, error: 'Preview generation failed' };
        }
    }

    const ready = await setupOffscreenDocument();
    if (!ready) return { success: false, error: 'Preview processor unavailable' };
    return browser.runtime.sendMessage({ action: 'generate_preview_process', data }) as any;
}

async function setupOffscreenDocument(): Promise<boolean> {
    const offscreenUrl = 'src/offscreen/processor.html';

    if (!(browser as any).offscreen) {
        // Not an error — see canGeneratePreviewsInPlace.
        if (canGeneratePreviewsInPlace()) {
            logger.log("[setupOffscreenDocument] No offscreen API (expected on Firefox); generating previews in the background page.");
            return true;
        }
        logger.warn("[setupOffscreenDocument] No offscreen API and no DOM in this context. Preview generation unavailable.");
        return false;
    }

    logger.log("[setupOffscreenDocument] Setting up offscreen document:", offscreenUrl);

    try {
        const contexts = await (browser.runtime as any).getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [browser.runtime.getURL(offscreenUrl)] });
        if (contexts && contexts.length > 0) {
            logger.log("[setupOffscreenDocument] Offscreen document already exists. Skipping creation.");
            return true;
        }
        logger.log("[setupOffscreenDocument] Creating offscreen document...");
        await (browser as any).offscreen.createDocument({
            url: offscreenUrl,
            reasons: ['DOM_PARSER', 'AUDIO_PLAYBACK', 'BLOBS' as any],
            justification: 'Canvas-based video preview generation'
        });
        logger.log("[setupOffscreenDocument] Offscreen document created. Waiting 800ms to allow initialization...");
        await new Promise((resolve) => setTimeout(resolve, 800));
        return true;
    } catch (e) {
        logger.error("[setupOffscreenDocument] Failed to create offscreen document:", e);
        return false;
    }
}
browser.runtime.onMessage.addListener((request: any, sender: any) => {
    logger.log("[onMessage] Received action:", request.action, "| from tab:", sender?.tab?.id, "url:", sender?.tab?.url?.substring(0, 80));
    if (request.action === "extract_fresh_m3u8") {
        const target = refreshTargetFor({ url: request.url, sourcePageUrl: request.sourcePageUrl });
        return doTabExtraction(target, { linkOnly: true }).then((res: ExtractionResult | null) => {
            const src = res?.src || null;
            if (!isSafeLinkReplacement(request.currentSrc, src)) {
                logger.warn('[extract_fresh_m3u8] Extracted a preview clip; keeping the existing source.', src);
                return { src: null, rejected: 'preview' };
            }
            return { src };
        });
    }
    if (request.action === "open_dashboard") { openDashboard(); return Promise.resolve(true); }
    if (request.action === "dashboard_opened") {
        // Fire and forget: the dashboard must not wait on a sweep to render.
        void runStaleLinkSweep();
        return Promise.resolve({ success: true });
    }
    if (request.action === "refresh_stale_links_now") {
        return runStaleLinkSweep(true);
    }
    if (request.action === "process_capture") return runCapturePipeline(request.data, sender?.tab?.id, sender?.tab?.windowId);
    if (request.action === "capture-video" || request.type === "capture-video") {
        // Mirror the keyboard-shortcut command path: forward to the sending
        // tab's content script (which holds the user's hover state).
        if (sender?.tab?.id) {
            void browser.tabs.sendMessage(sender.tab.id, { type: "capture-video" }).catch(() => {});
        }
        return Promise.resolve(true);
    }
    if (request.action === "generate_preview") {
        return requestPreviewGeneration(request.data);
    }
    if (request.action === "generate_preview_process") return undefined;

    // === Vault runtime handlers ===
    // The unlocked vault state lives in this background context only.
    // Other contexts (dashboard, content, offscreen) talk to it via these
    // runtime messages. See src/lib/vault-runtime.ts.
    if (request.action === "vault.setup") {
        return runtimeSetupVault(request.pin, request.algorithm)
            .then(() => ({ success: true }))
            .catch((e: any) => {
                logger.error('[vault.setup] failed:', e);
                return { success: false, error: 'Vault setup failed' };
            });
    }
    if (request.action === "vault.unlock") {
        return runtimeUnlockVault(request.pin)
            .then(ok => ({ success: ok }))
            .catch((e: any) => {
                logger.error('[vault.unlock] failed:', e);
                return { success: false, error: 'Vault unlock failed' };
            });
    }
    if (request.action === "vault.lock") {
        runtimeLockVault();
        return Promise.resolve({ success: true });
    }
    if (request.action === "vault.status") {
        return vaultStatus().then(s => ({ success: true, ...s }));
    }
    if (request.action === "vault.destroy") {
        return destroyVault().then(() => ({ success: true }));
    }
    if (request.action === "preview.save") {
        // request: { videoUrl, blobB64, mimeType }
        // Binary must arrive base64-encoded: runtime messages are JSON-serialized,
        // so a Uint8Array would land here as a numeric-key object and rebuild empty.
        const bytes = base64ToBytes(request.blobB64 ?? '');
        if (bytes.length === 0) {
            logger.error('[preview.save] refusing to store an empty preview for:', request.videoUrl);
            return Promise.resolve({ success: false, error: 'Preview payload was empty' });
        }
        const blob = new Blob([bytes as BlobPart], { type: request.mimeType || 'application/octet-stream' });
        return savePreviewBlob(request.videoUrl, blob)
            .then(() => ({ success: true }))
            .catch((e: any) => {
                logger.error('[preview.save] failed:', e);
                return { success: false, error: 'Preview save failed' };
            });
    }
    if (request.action === "preview.get") {
        return getPreviewBlob(request.videoUrl).then(async (blob) => {
            if (!blob || blob.size === 0) return { success: true, found: false };
            const bytes = new Uint8Array(await blob.arrayBuffer());
            return { success: true, found: true, blobB64: bytesToBase64(bytes), mimeType: blob.type };
        }).catch((e: any) => {
            logger.error('[preview.get] failed:', e);
            return { success: false, error: 'Preview retrieval failed' };
        });
    }
    if (request.action === "preview.delete") {
        return deletePreview(request.videoUrl).then(() => ({ success: true }));
    }
    if (request.action === "preview.clear_all") {
        return dbClearPreviews().then(() => ({ success: true }));
    }
    // === end vault runtime handlers ===

    if (request.action === "download_debug_logs") { logger.downloadLogFile(); return Promise.resolve(true); }
    if (request.action === "run_full_backup") {
        return downloadFullVaultBackup('manual')
            .then(result => result)
            .catch(err => {
                logger.error('[run_full_backup] failed:', err);
                return { success: false, error: 'Backup operation failed' };
            });
    }
    if (request.action === "get_backup_settings") {
        return getBackupSettings()
            .then(settings => ({ success: true, settings }))
            .catch(err => {
                logger.error('[get_backup_settings] failed:', err);
                return { success: false, error: 'Failed to retrieve backup settings' };
            });
    }
    if (request.action === "save_backup_settings") {
        return saveBackupSettings(request.settings)
            .then(scheduleDailyBackupAlarm)
            .then(() => ({ success: true }))
            .catch(err => {
                logger.error('[save_backup_settings] failed:', err);
                return { success: false, error: 'Failed to save backup settings' };
            });
    }
    logger.warn("[onMessage] Unknown action received:", request.action);
    return undefined;
});

browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === DAILY_BACKUP_ALARM) {
        void runAutomaticBackup();
    }
});

browser.runtime.onInstalled.addListener(() => {
    void scheduleDailyBackupAlarm();
// Vaults saved before the URL index existed: build it once so content scripts
// can stop reading the full library.
void ensureSavedUrlIndex().catch((e) => logger.warn("[startup] Could not build saved URL index:", e));
});

browser.runtime.onStartup.addListener(() => {
    void scheduleDailyBackupAlarm();
});

void scheduleDailyBackupAlarm();

browser.action.onClicked.addListener(() => {
    logger.log("[action.onClicked] Extension icon clicked. Opening dashboard.");
    openDashboard();
});

browser.commands.onCommand.addListener(async (command) => {
    logger.log("[commands.onCommand] Command received:", command);
    if (command === "_execute_action" || command === "open-dashboard") {
        openDashboard();
    } else if (command === "capture-video") {
        try {
            const tabs = await browser.tabs.query({ active: true, currentWindow: true });
            const activeTab = tabs[0];
            logger.log("[commands.onCommand] capture-video. Active tab:", activeTab?.id, "url:", activeTab?.url?.substring(0, 80));
            if (!activeTab?.id || !activeTab.url || activeTab.url.startsWith('chrome:')) {
                logger.warn("[commands.onCommand] Cannot capture - no valid active tab.");
                return;
            }

            try {
                await browser.tabs.sendMessage(activeTab.id, { type: "capture-video" });
                logger.log("[commands.onCommand] Sent capture-video to content script.");
            } catch (error) {
                logger.warn("[commands.onCommand] Content script not available on tab. Showing alert.", error);
                try {
                    await browser.scripting.executeScript({
                        target: { tabId: activeTab.id },
                        func: () => alert("[Vault Central] Extension script is not active on this page. Please refresh.")
                    });
                } catch (e) {
                    logger.error("[commands.onCommand] executeScript for alert also failed:", e);
                }
            }
        } catch (error) {
            logger.error("[commands.onCommand] Unexpected error handling capture-video command:", error);
        }
    }
});
