/** Session partition shared by every provider webview and its sign-in windows. */
export const PROVIDER_PARTITION = 'persist:webtool';

export type SitePermission = 'microphone' | 'camera' | 'clipboard-read';

const SITE_PERMISSION_LABELS: Record<SitePermission, string> = {
  microphone: 'use your microphone',
  camera: 'use your camera',
  'clipboard-read': 'read your clipboard',
};

/** Matches Chromium's transient user activation window. */
const USER_GESTURE_WINDOW_MS = 5000;

const USER_GESTURE_INPUT_TYPES = new Set(['mouseDown', 'keyDown', 'rawKeyDown', 'gestureTap', 'touchEnd']);

/** Returns true for the addresses a provider webview may be created with. */
export function isAllowedProviderUrl(url: string | undefined): boolean {
  if (!url || url === 'about:blank') return true;
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** Returns the storage key for one site and one permission. */
export function sitePermissionKey(origin: string, permission: SitePermission): string {
  return `${origin}|${permission}`;
}

/** Returns the question shown to the user, e.g. "https://a.com wants to use your microphone and use your camera". */
export function describeSitePermissionRequest(origin: string, permissions: SitePermission[]): string {
  return `${origin} wants to ${permissions.map(permission => SITE_PERMISSION_LABELS[permission]).join(' and ')}`;
}

/**
 * Tracks real clicks, taps and key presses per page, so a page cannot open the
 * user's browser on its own. Each gesture pays for one external link.
 */
export function createUserGestureTracker(now: () => number = Date.now) {
  const lastGesture = new WeakMap<object, number>();

  const isRecent = (page: object) => {
    const time = lastGesture.get(page);
    return time !== undefined && now() - time <= USER_GESTURE_WINDOW_MS;
  };

  return {
    record(page: object, inputType: string) {
      if (USER_GESTURE_INPUT_TYPES.has(inputType)) lastGesture.set(page, now());
    },
    isRecent,
    consume(page: object): boolean {
      const recent = isRecent(page);
      lastGesture.delete(page);
      return recent;
    },
  };
}
