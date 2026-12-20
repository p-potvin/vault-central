export const STORAGE_KEYS = {
  SAVED_VIDEOS: 'savedVideos',
  /**
   * Just the saved item URLs, kept in step with SAVED_VIDEOS by saveVideos().
   * Content scripts run in every tab and only need to know "is this link
   * saved?"; reading SAVED_VIDEOS there would pull every record (thumbnails are
   * inline data URLs) into every page on every load.
   */
  SAVED_URL_INDEX: 'savedVideoUrlIndex',
  PIN_SETTINGS: 'pinSettings',
  VAULT_MATERIAL: 'vaultMaterial',
  CUSTOM_THEME: 'customTheme',
  ACTIVE_TAB_ID: 'activeDashboardTabId',
  LAST_STALE_SWEEP: 'lastStaleLinkSweepAt'
} as const;

export const VAULT_CONFIG = {
  DEFAULT_LOCK_TIMEOUT: 3600000, // 1 hour
  NEVER_LOCK_TIMEOUT: -1,
  DEFAULT_PIN_LENGTH: 4,
} as const;

export const NOTIFICATION_CONFIG = {
  DURATION: 3000,
  STACK_OFFSET: 60,
  Z_INDEX: 9999,
} as const;
