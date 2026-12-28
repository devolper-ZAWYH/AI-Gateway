const { app, BrowserWindow, WebContentsView, session, shell, Menu, Tray, nativeImage, ipcMain, systemPreferences, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { ALLOWED_OPEN_SCHEMES, getProviderPopupRoute }: typeof import('./popupRouting') = require('./popupRouting');
const {
  PROVIDER_PARTITION,
  createUserGestureTracker,
  describeSitePermissionRequest,
  isAllowedProviderUrl,
  sitePermissionKey,
}: typeof import('./providerSecurity') = require('./providerSecurity');
const { normalizeTrayIcon } = require('./trayIcon');

type SitePermission = import('./providerSecurity').SitePermission;

const isDevelopment = !app.isPackaged;
const isE2E = process.env.AI_GATE_E2E === '1';

if (process.env.AI_GATE_E2E_USER_DATA_DIR) {
  app.setPath('userData', process.env.AI_GATE_E2E_USER_DATA_DIR);
}

// Hardware acceleration enabled for smoother UI performance

// Enforce single instance
const gotSingleInstanceLock = isE2E || app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    // Someone tried to run a second instance, focus our window
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.setSkipTaskbar(false);
        mainWindow.show();
        mainWindow.focus();
      }
    } catch {}
  });
}

// Global variables for tray and window
let mainWindow: any = null;
let tray: any = null;
let providerContextMenu: any = null;
const pendingNativeMediaAccessRequests = new Map<string, Promise<boolean>>();
const userGestures = createUserGestureTracker();

// Site permissions answered with "Allow" or "Decline" last until the app quits.
// "Always Allow" is saved in SITE_PERMISSIONS_FILE.
const sessionAllowedSitePermissions = new Set<string>();
const sessionDeclinedSitePermissions = new Set<string>();
const pendingSitePermissionPrompts = new Map<string, Promise<boolean>>();

type ShortcutMode = 'standard' | 'prefix';
type KeyCombo = string[];

interface ShortcutIpcConfig {
  id: string;
  name: string;
  mode: ShortcutMode;
  keys: KeyCombo[];
}

interface ActiveShortcutPrefix {
  shortcuts: ShortcutIpcConfig[];
  nextStep: number;
}

// Global flag to track if app is quitting
declare global {
  var isQuiting: boolean;
  var shortcutConfig: ShortcutIpcConfig[];
  var shortcutRecordingActive: boolean;
  var activeShortcutPrefix: ActiveShortcutPrefix | null;
  var shortcutPrefixTimer: any;
}

// Initialize the global flag
global.isQuiting = false;
global.shortcutConfig = [];
global.shortcutRecordingActive = false;
global.activeShortcutPrefix = null;
global.shortcutPrefixTimer = null;

const codeKeyLabels = new Map([
  ['Backquote', '`'],
  ['Minus', '-'],
  ['Equal', '='],
  ['NumpadAdd', '+'],
  ['NumpadSubtract', '-'],
  ['NumpadEqual', '='],
  ['BracketLeft', '['],
  ['BracketRight', ']'],
  ['Backslash', '\\'],
  ['Semicolon', ';'],
  ['Quote', "'"],
  ['Comma', ','],
  ['Period', '.'],
  ['Slash', '/'],
  ['Space', 'Space'],
]);

/** Loads the ESM-only provider context-menu helper from the CommonJS main bundle. */
const loadProviderContextMenu = async () => {
  const dynamicImport = new Function('specifier', 'return import(specifier)');
  const module = await dynamicImport('electron-context-menu');
  return module.default;
};

/** Returns true when a URL can safely make normal web permission requests. */
const isHttpUrl = (url: string) => {
  return /^https?:\/\//i.test(url);
};

/** Returns the best origin URL from an Electron permission details payload. */
const getPermissionRequestUrl = (details: any) => {
  return details?.requestingUrl || details?.securityOrigin || details?.embeddingOrigin || '';
};

/** Returns a normalized origin string for an Electron permission request. */
const getPermissionOrigin = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
};

/** Returns true when an Electron permission name represents media capture. */
const isMediaPermission = (permission: string) => {
  return ['media', 'audioCapture', 'videoCapture', 'microphone', 'camera'].includes(permission);
};

/** Returns the native macOS media types implied by an Electron permission request. */
const getNativeMediaTypes = (permission: string, details: any): Array<'microphone' | 'camera'> => {
  const mediaTypes = new Set<'microphone' | 'camera'>();
  const requestedTypes = details?.mediaTypes || [];

  if (permission === 'audioCapture' || permission === 'microphone' || requestedTypes.includes('audio') || details?.mediaType === 'audio') {
    mediaTypes.add('microphone');
  }
  if (permission === 'videoCapture' || permission === 'camera' || requestedTypes.includes('video') || details?.mediaType === 'video') {
    mediaTypes.add('camera');
  }
  // Unknown media type: require both rather than guessing the less sensitive one.
  if (mediaTypes.size === 0) mediaTypes.add('microphone').add('camera');

  return [...mediaTypes];
};

/** Returns true when native macOS microphone/camera access is already granted. */
const hasNativeMediaAccess = (mediaTypes: Array<'microphone' | 'camera'>) => {
  if (process.platform !== 'darwin') return true;
  const statuses = mediaTypes.map(mediaType => ({
    mediaType,
    status: systemPreferences.getMediaAccessStatus(mediaType),
  }));
  return statuses.every(item => item.status === 'granted');
};

/** Requests one native macOS media permission with in-flight de-duplication. */
const requestNativeMediaTypeAccess = (mediaType: 'microphone' | 'camera') => {
  if (process.platform !== 'darwin') return Promise.resolve(true);

  const status = systemPreferences.getMediaAccessStatus(mediaType);
  if (status === 'granted') return Promise.resolve(true);
  if (status === 'denied' || status === 'restricted') return Promise.resolve(false);

  const pendingRequest = pendingNativeMediaAccessRequests.get(mediaType);
  if (pendingRequest) return pendingRequest;

  const request = systemPreferences.askForMediaAccess(mediaType)
    .finally(() => pendingNativeMediaAccessRequests.delete(mediaType));
  pendingNativeMediaAccessRequests.set(mediaType, request);
  return request;
};

/** Requests any missing native macOS microphone/camera permission. */
const requestNativeMediaAccess = async (mediaTypes: Array<'microphone' | 'camera'>) => {
  if (process.platform !== 'darwin') return true;

  for (const mediaType of mediaTypes) {
    const granted = await requestNativeMediaTypeAccess(mediaType);
    if (!granted) return false;
  }

  return true;
};

/** Returns true when the user already allowed a site to use a permission. */
const isSitePermissionAllowed = (origin: string, permission: SitePermission) => {
  const key = sitePermissionKey(origin, permission);
  return sessionAllowedSitePermissions.has(key) || getAllowlist(SITE_PERMISSIONS_FILE).includes(key);
};

/** Asks the user whether a site may use the given permissions. */
const promptForSitePermissions = async (origin: string, permissions: SitePermission[]) => {
  const keys = permissions.map(permission => sitePermissionKey(origin, permission));
  const opts = {
    type: 'question' as const,
    title: 'Allow access?',
    message: describeSitePermissionRequest(origin, permissions),
    detail: 'Only allow this if you trust the site and just asked it to do something that needs this.',
    buttons: ['Allow', 'Always Allow', 'Decline'],
    defaultId: 2,
    cancelId: 2,
  };
  const parent = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow : undefined;
  const { response } = await (parent ? dialog.showMessageBox(parent, opts) : dialog.showMessageBox(opts));

  if (response !== 0 && response !== 1) {
    keys.forEach(key => sessionDeclinedSitePermissions.add(key));
    return false;
  }
  for (const key of keys) {
    sessionDeclinedSitePermissions.delete(key);
    sessionAllowedSitePermissions.add(key);
    if (response === 1) addToAllowlist(SITE_PERMISSIONS_FILE, key);
  }
  return true;
};

/** Resolves a site's permission request, prompting only for what is not yet allowed. */
const requestSitePermissions = (contents: any, origin: string, permissions: SitePermission[]) => {
  const missing = permissions.filter(permission => !isSitePermissionAllowed(origin, permission));
  if (missing.length === 0) return Promise.resolve(true);

  // After a "Decline", only ask again if the user just interacted with the page,
  // so a site cannot wear the user down with repeated prompts.
  const wasDeclined = missing.some(permission => sessionDeclinedSitePermissions.has(sitePermissionKey(origin, permission)));
  if (wasDeclined && !(contents && userGestures.isRecent(contents))) return Promise.resolve(false);

  const promptKey = missing.map(permission => sitePermissionKey(origin, permission)).join(',');
  const pendingPrompt = pendingSitePermissionPrompts.get(promptKey);
  if (pendingPrompt) return pendingPrompt;

  const prompt = promptForSitePermissions(origin, missing)
    .finally(() => pendingSitePermissionPrompts.delete(promptKey));
  pendingSitePermissionPrompts.set(promptKey, prompt);
  return prompt;
};

/** Makes provider webviews ask the user before using the microphone, camera or clipboard. */
const configureProviderPermissions = (providerSession: any) => {
  providerSession.setPermissionCheckHandler((_webContents: any, permission: string, requestingOrigin: string, details: any) => {
    const url = requestingOrigin || getPermissionRequestUrl(details);
    if (permission.startsWith('clipboard') && permission !== 'clipboard-read') {
      // Write variants (clipboard-write, clipboard-sanitized-write): grant for HTTPS or
      // empty origin (Electron webview quirk on some platforms). Session only serves
      // user-configured HTTPS AI tool URLs so empty origin is safe to allow.
      return url === '' || isHttpUrl(url);
    }

    const origin = getPermissionOrigin(url);
    if (!isHttpUrl(url) || !origin) return false;
    if (permission === 'clipboard-read') return isSitePermissionAllowed(origin, permission);
    if (!isMediaPermission(permission)) return false;

    const mediaTypes = getNativeMediaTypes(permission, details);
    return mediaTypes.every(mediaType => isSitePermissionAllowed(origin, mediaType)) && hasNativeMediaAccess(mediaTypes);
  });

  providerSession.setPermissionRequestHandler((contents: any, permission: string, callback: (granted: boolean) => void, details: any) => {
    // Media requests carry the asking frame's origin; an embedded frame must not
    // borrow the permission of the page around it.
    const url = details?.securityOrigin || getPermissionRequestUrl(details);
    if (permission.startsWith('clipboard') && permission !== 'clipboard-read') {
      callback(url === '' || isHttpUrl(url));
      return;
    }

    const origin = getPermissionOrigin(url);
    const isMedia = isMediaPermission(permission);
    if (!isHttpUrl(url) || !origin || (!isMedia && permission !== 'clipboard-read')) {
      callback(false);
      return;
    }

    const mediaTypes = isMedia ? getNativeMediaTypes(permission, details) : [];
    requestSitePermissions(contents, origin, isMedia ? mediaTypes : ['clipboard-read'])
      .then(granted => granted && requestNativeMediaAccess(mediaTypes))
      .then(granted => callback(granted))
      .catch(() => callback(false));
  });
};

/** Installs a browser-like context menu for one provider webview. */
const installProviderContextMenu = (contents: any) => {
  if (contents.getType?.() !== 'webview' || !providerContextMenu) return;
  providerContextMenu({
    window: contents,
    showSelectAll: true,
    showCopyImageAddress: true,
    showCopyVideoAddress: true,
    showSaveImage: false,
    showSaveImageAs: false,
    showSaveVideo: false,
    showSaveVideoAs: false,
    showSaveLinkAs: false,
    showServices: process.platform === 'darwin',
    showInspectElement: isDevelopment,
  });
};

// Keep this local copy paired with src/lib/shortcutUtils.ts. The main process
// cannot rely on renderer shortcut handling because webviews consume keys first.

/** Normalizes Electron input key names to shortcut setting labels. */
const normalizeShortcutKey = (key: string) => {
  const lowerKey = key.toLowerCase();
  if (lowerKey === 'control' || lowerKey === 'ctrl') return 'Ctrl';
  if (lowerKey === 'command' || lowerKey === 'cmd' || lowerKey === 'meta') return 'Meta';
  if (lowerKey === 'option' || lowerKey === 'alt') return 'Alt';
  if (lowerKey === 'shift') return 'Shift';
  if (lowerKey === 'mod') return 'Mod';
  if (key === ' ') return 'Space';
  return key.length === 1 ? lowerKey : key;
};

/** Returns the unshifted physical key label for printable Electron input. */
const shortcutKeyFromInput = (input: any) => {
  const code = input.code || '';
  if (/^Digit[0-9]$/.test(code)) return code.replace('Digit', '');
  if (/^Numpad[0-9]$/.test(code)) return code.replace('Numpad', '');
  if (/^Key[A-Z]$/.test(code)) return code.replace('Key', '').toLowerCase();

  return normalizeShortcutKey(codeKeyLabels.get(code) || input.key || '');
};

/** Returns true when a key label is a shortcut modifier. */
const isShortcutModifier = (key: string) => {
  return ['Mod', 'Ctrl', 'Meta', 'Alt', 'Shift'].includes(normalizeShortcutKey(key));
};

/** Returns the browser zoom shortcut id for Electron input, if any. */
const getBrowserZoomShortcutIdFromInput = (input: any) => {
  const inputKey = shortcutKeyFromInput(input);
  const isPrimary = (!!input.control || !!input.meta) && !input.alt;
  if (!isPrimary) return null;
  if (inputKey === '=' || inputKey === '+') return 'browser-zoom-in';
  if (!input.shift && inputKey === '-') return 'browser-zoom-out';
  if (!input.shift && inputKey === '0') return 'browser-zoom-reset';
  return null;
};

/** Checks whether Electron input matches a stored shortcut combo. */
const shortcutComboMatchesInput = (combo: KeyCombo, input: any, allowExtraMod = false) => {
  const normalizedCombo = combo.map(normalizeShortcutKey);
  const wantsMod = normalizedCombo.includes('Mod');
  const wantsCtrl = normalizedCombo.includes('Ctrl');
  const wantsMeta = normalizedCombo.includes('Meta');
  const wantsAlt = normalizedCombo.includes('Alt');
  const wantsShift = normalizedCombo.includes('Shift');
  const expectedKey = normalizedCombo.find(key => !isShortcutModifier(key));
  const inputKey = shortcutKeyFromInput(input);

  if (wantsMod) {
    if (!input.control && !input.meta) return false;
  } else if (!allowExtraMod) {
    if (!!input.control !== wantsCtrl) return false;
    if (!!input.meta !== wantsMeta) return false;
  } else if (wantsCtrl || wantsMeta) {
    if (!!input.control !== wantsCtrl) return false;
    if (!!input.meta !== wantsMeta) return false;
  }

  if (!!input.alt !== wantsAlt) return false;
  if (!!input.shift !== wantsShift) return false;
  return !!expectedKey && expectedKey.toLowerCase() === inputKey.toLowerCase();
};

/** Sends a shortcut payload to the renderer process. */
const sendShortcutPayload = (payload: any) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('shortcut', payload);
  }
};

/** Clears any pending prefix shortcut sequence. */
const clearShortcutPrefix = () => {
  global.activeShortcutPrefix = null;
  if (global.shortcutPrefixTimer) {
    clearTimeout(global.shortcutPrefixTimer);
    global.shortcutPrefixTimer = null;
  }
};

/** Starts waiting for the next key in a prefix shortcut sequence. */
const activateShortcutPrefix = (shortcuts: ShortcutIpcConfig[]) => {
  global.activeShortcutPrefix = { shortcuts, nextStep: 1 };
  if (global.shortcutPrefixTimer) clearTimeout(global.shortcutPrefixTimer);
  global.shortcutPrefixTimer = setTimeout(() => {
    clearShortcutPrefix();
    sendShortcutPayload({ type: 'prefix-cancel' });
  }, 2000);
  sendShortcutPayload({ type: 'prefix-active', shortcutId: shortcuts[0]?.id });
};

/** Handles configurable shortcuts before Electron webviews consume them. */
const handleShortcutInput = (event: any, input: any) => {
  if (input.type !== 'keyDown') return;
  if (global.shortcutRecordingActive) return;

  const key = normalizeShortcutKey(input.key || '');
  const browserZoomShortcutId = getBrowserZoomShortcutIdFromInput(input);
  if (browserZoomShortcutId) {
    event.preventDefault();
    sendShortcutPayload({ type: 'action', shortcutId: browserZoomShortcutId });
    return;
  }

  const isPrimaryOnly = (!!input.control || !!input.meta) && !input.shift && !input.alt;
  const isPrimaryShift = (!!input.control || !!input.meta) && !!input.shift && !input.alt;
  const shouldNeutralizeNativeClose = key === 'w' && (isPrimaryOnly || isPrimaryShift);

  const activePrefix = global.activeShortcutPrefix;
  if (activePrefix) {
    if (key === 'Escape') {
      event.preventDefault();
      clearShortcutPrefix();
      sendShortcutPayload({ type: 'prefix-cancel' });
      return;
    }

    const matchingShortcuts = activePrefix.shortcuts.filter(shortcut => {
      const expectedCombo = shortcut.keys[activePrefix.nextStep];
      return expectedCombo && shortcutComboMatchesInput(expectedCombo, input, true);
    });

    if (matchingShortcuts.length > 0) {
      event.preventDefault();
      const nextStep = activePrefix.nextStep + 1;
      const completedShortcut = matchingShortcuts.find(shortcut => nextStep >= shortcut.keys.length);
      if (completedShortcut) {
        clearShortcutPrefix();
        sendShortcutPayload({ type: 'action', shortcutId: completedShortcut.id });
      } else {
        global.activeShortcutPrefix = { shortcuts: matchingShortcuts, nextStep };
      }
      return;
    }

    clearShortcutPrefix();
    sendShortcutPayload({ type: 'prefix-cancel' });
  }

  const prefixShortcuts = global.shortcutConfig.filter(shortcut =>
    shortcut.mode === 'prefix' &&
    shortcut.keys.length > 0 &&
    shortcutComboMatchesInput(shortcut.keys[0], input)
  );

  if (prefixShortcuts.length > 0) {
    event.preventDefault();
    const completedShortcut = prefixShortcuts.find(shortcut => shortcut.keys.length === 1);
    if (completedShortcut) {
      sendShortcutPayload({ type: 'action', shortcutId: completedShortcut.id });
    } else {
      activateShortcutPrefix(prefixShortcuts.filter(shortcut => shortcut.keys.length > 1));
    }
    return;
  }

  const standardShortcut = global.shortcutConfig.find(shortcut =>
    shortcut.mode === 'standard' &&
    shortcut.keys.length === 1 &&
    shortcutComboMatchesInput(shortcut.keys[0], input)
  );

  if (standardShortcut) {
    event.preventDefault();
    sendShortcutPayload({ type: 'action', shortcutId: standardShortcut.id });
    return;
  }

  if (shouldNeutralizeNativeClose) {
    event.preventDefault();
  }
};

// Parse CLI flags once
const launchArgs = process.argv.slice(1);
const launchedHidden = launchArgs.includes('--hidden');

// Wayland support detection and configuration.
// All feature flags are merged into a single appendSwitch call to avoid the
// Chromium behaviour where the last --enable-features= wins and silently
// drops earlier values.
const detectAndEnableWayland = () => {
  const isWaylandSession =
    process.env.WAYLAND_DISPLAY ||
    process.env.XDG_SESSION_TYPE === 'wayland' ||
    process.env.NIXOS_OZONE_WL === '1' ||
    // Honour the modern Electron ≥28 hint env var (also set by the Flatpak)
    process.env.ELECTRON_OZONE_PLATFORM_HINT === 'auto' ||
    process.env.ELECTRON_OZONE_PLATFORM_HINT === 'wayland';

  // Collect all --enable-features values so we emit exactly one switch.
  const enableFeatures: string[] = [];

  if (isWaylandSession) {
    console.log('🖥️  Detected Wayland session - Enabling native Wayland support...');

    enableFeatures.push(
      'WaylandWindowDecorations',
      'VaapiIgnoreDriverChecks',
      'VaapiVideoDecoder',
      'VaapiVideoEncoder',
      'AcceleratedVideoDecoder',
      'AcceleratedVideoEncoder',
      'UseMultiPlaneFormatForHardwareVideo',
      'Ozone',
    );

    // Hint Electron to prefer Wayland over XWayland when available.
    // Using 'auto' rather than forcing 'wayland' lets Electron fall back to
    // XWayland gracefully (avoids black windows when GPU sandbox is restricted).
    app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  } else {
    const displayServer = process.env.DISPLAY ? 'X11/Xwayland' : 'Unknown';
    console.log(`🖥️  Display server: ${displayServer}`);
  }

  // Merge any additional features from ELECTRON_ARGS (NixOS / advanced users).
  // We do this here — rather than in a separate function — so everything lands
  // in a single --enable-features switch and Chromium sees all flags.
  const electronArgs = process.env.ELECTRON_ARGS;
  if (electronArgs) {
    console.log('📋 Applying custom ELECTRON_ARGS from environment...');
    // Split by whitespace to get individual flags, then for each
    // --enable-features=A,B,C split the value part by commas.
    // Splitting the whole string by commas first would corrupt flags like
    // --enable-features=FeatureA,FeatureB (only FeatureA would survive).
    const extraFeatures = electronArgs
      .split(/\s+/)
      .filter((flag: string) => flag && flag.startsWith('--enable-features='))
      .flatMap((flag: string) => flag.replace('--enable-features=', '').split(','));

    if (extraFeatures.length > 0) {
      enableFeatures.push(...extraFeatures);
    }
  }

  // Emit exactly one --enable-features switch (avoids Chromium "last wins" bug).
  if (enableFeatures.length > 0) {
    const featureList = [...new Set(enableFeatures)].join(',');
    console.log(`   Features: ${featureList}`);
    app.commandLine.appendSwitch('enable-features', featureList);
    if (isWaylandSession) console.log('✅ Wayland flags enabled');
  }
};

// Call before app is ready
detectAndEnableWayland();

function createWindow() {
  // Create the browser window.
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    autoHideMenuBar: true,
    show: false, // We'll decide to show based on flags later
    frame: true, // Keep frame but hide menu bar
    titleBarStyle: 'default',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webviewTag: true,
      // Re-enable security; we now rely on relative paths and loadFile
      webSecurity: true,
      allowRunningInsecureContent: false,
      devTools: false,
      nativeWindowOpen: true,
      spellcheck: true,
      preload: path.join(__dirname, 'preload.js'),
      // backgroundThrottling: false
    }
  });

  // Remove the application menu entirely
  Menu.setApplicationMenu(null);

  // Load the app
  console.log('Environment:', process.env.NODE_ENV);
  console.log('isDevelopment:', isDevelopment);
  if (isDevelopment) {
    const devUrl = process.env.AI_GATE_E2E_DEV_SERVER_URL || 'http://localhost:5173';
    console.log('Loading app from:', devUrl);
    mainWindow.loadURL(devUrl);
  } else {
    // In packaged builds, resolve from app.asar root
    // When packaged, app.getAppPath() resolves to resources/app.asar by default
    const appPath = app.getAppPath();
    const filePath = path.join(appPath, 'dist/index.html');
    console.log('Loading app from file:', filePath);
    try {
      const exists = fs.existsSync(filePath);
      console.log('dist/index.html exists:', exists);
      if (!exists) {
        console.error('dist/index.html not found at', filePath);
      }
    } catch (e) {
      console.error('Error checking dist path:', e);
    }
    mainWindow.loadFile(filePath);
  }

  // Determine startup behavior: only minimize when launched with --hidden
  const shouldStartMinimized = launchedHidden;

  // Open the DevTools only in development and not when starting minimized
  if (isDevelopment && !shouldStartMinimized && !isE2E) {
    mainWindow.webContents.openDevTools();
    try {
      mainWindow.webContents.openDevTools({ mode: 'detach' });
    } catch {}
  }

  // Extra diagnostics for blank windows
  mainWindow.webContents.on('did-fail-load', (_e: any, code: any, desc: any, url: string) => {
    console.error('did-fail-load', { code, desc, url });
  });
  mainWindow.webContents.on('render-process-gone', (_e: any, details: any) => {
    console.error('render-process-gone', details);
  });
  mainWindow.webContents.on('crashed', () => {
    console.error('webContents crashed');
  });

  // Handle external links - open all in external browser
  mainWindow.webContents.setWindowOpenHandler(({ url }: { url: string }) => {
    if (ALLOWED_OPEN_SCHEMES.some(s => url.toLowerCase().startsWith(s))) shell.openExternal(url);
    return { action: 'deny' };
  });

  // Configure session headers only for our app, do not override external sites (e.g., Google auth)
  session.defaultSession.webRequest.onHeadersReceived((details: any, callback: any) => {
    try {
      const url = details.url || '';
      const isAppUrl = url.startsWith('file://') || url.startsWith('http://localhost:5173');
      if (isAppUrl) {
        callback({
          responseHeaders: {
            ...details.responseHeaders,
            'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src * data:; connect-src *; font-src 'self' data:"
          }
        });
        return;
      }
    } catch {}
    callback({ responseHeaders: details.responseHeaders });
  });
  
  // Create a persistent session for webviews to retain logins and permissions
  configureProviderPermissions(session.fromPartition(PROVIDER_PARTITION));

  // Handle window events
  mainWindow.on('close', (event: any) => {
    // Only prevent close if not explicitly quitting
    if (!isE2E && !global.isQuiting) {
      event.preventDefault();
      // Hide the window instead of closing it
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.hide();
      }
    }
  });

  // Show or keep hidden when it's ready, based on flag
  mainWindow.once('ready-to-show', () => {
    if (shouldStartMinimized) {
      mainWindow.setSkipTaskbar(true);
      return;
    }
    mainWindow.setSkipTaskbar(false);
    mainWindow.show();
  });
}

function createTray() {
  // Resolve icon from packaged app resources
  // Try platform-specific icons first, then fall back to PNG (works everywhere)
  const appPath = app.getAppPath();
  const resourcesPath = process.resourcesPath || '';

  const candidatePaths = [
    // Windows .ico
    path.join(appPath, 'icons/win/favicon.ico'),
    path.join(resourcesPath, 'icons/win/favicon.ico'),
    path.join(__dirname, '../icons/win/favicon.ico'),
    // PNG (works on all platforms including Linux)
    path.join(appPath, 'icons/png/favicon.png'),
    path.join(resourcesPath, 'icons/png/favicon.png'),
    path.join(__dirname, '../icons/png/favicon.png'),
    // Common Linux system install paths
    '/usr/share/pixmaps/ai-gate.png',
    '/usr/share/icons/hicolor/256x256/apps/ai-gate.png',
  ];

  let icon = null;
  for (const p of candidatePaths) {
    try {
      if (fs.existsSync(p)) {
        const test = nativeImage.createFromPath(p);
        if (!test.isEmpty()) {
          icon = test;
          console.log('Using tray icon from:', p);
          break;
        }
      }
    } catch {}
  }

  // If no icon found, create a minimal 16x16 PNG programmatically
  // (nativeImage.createFromBuffer does NOT support SVG — only PNG/JPEG/BMP)
  if (!icon) {
    console.log('Creating fallback tray icon...');
    // Minimal 16x16 blue square PNG (raw RGBA → nativeImage)
    const size = 16;
    const buffer = Buffer.alloc(size * size * 4);
    for (let i = 0; i < size * size; i++) {
      buffer[i * 4 + 0] = 59;   // R (blue-500: #3b82f6)
      buffer[i * 4 + 1] = 130;  // G
      buffer[i * 4 + 2] = 246;  // B
      buffer[i * 4 + 3] = 255;  // A
    }
    icon = nativeImage.createFromBuffer(buffer, { width: size, height: size });
  }
  
  const trayIcon = normalizeTrayIcon(icon);

  // Create the tray
  tray = new Tray(trayIcon);
  
  // Force set the image again to ensure it's properly loaded
  tray.setImage(trayIcon);
  
  // Add some debugging
  console.log('Tray created with icon size:', trayIcon.getSize());
  console.log('Tray icon is empty:', trayIcon.isEmpty());

  // Create context menu for the tray
  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Show AI Gate',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.setSkipTaskbar(false);
          mainWindow.show();
          mainWindow.focus();
        }
      }
    },
    {
      label: 'Quit',
      click: () => {
        global.isQuiting = true;
        app.quit();
      }
    }
  ]);

  tray.setContextMenu(contextMenu);
  tray.setToolTip('AI Gate');

  // Single-click to toggle show/hide for instant access
  tray.on('click', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isVisible()) {
        mainWindow.hide();
        mainWindow.setSkipTaskbar(true);
      } else {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.setSkipTaskbar(false);
        mainWindow.show();
        mainWindow.focus();
      }
    }
  });

  // Double-click to show window
  tray.on('double-click', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.setSkipTaskbar(false);
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function getStoredSettings() {
  try {
    const userDataPath = app.getPath('userData');
    const settingsPath = path.join(userDataPath, 'settings.json');
    
    if (fs.existsSync(settingsPath)) {
      const settingsData = fs.readFileSync(settingsPath, 'utf8');
      return JSON.parse(settingsData);
    }
  } catch (error) {
    console.error('Error reading settings:', error);
  }
  
  // Defaults
  return { autostart: false, startMinimized: false };
}

function setStoredSettings(settings: any) {
  try {
    const userDataPath = app.getPath('userData');
    const settingsPath = path.join(userDataPath, 'settings.json');
    
    // Ensure directory exists
    const dir = path.dirname(settingsPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  } catch (error) {
    console.error('Error writing settings:', error);
  }
}

// Persistent "Always Allow" lists. Each has its own file so the renderer's
// whole-object set-settings never clobbers it.
// Pop-ups: opener→destination domain pairs, keyed "openerHost>destHost".
const POPUP_ALLOWLIST_FILE = 'popup-allowlist.json';
// Microphone, camera and clipboard: keyed "origin|permission".
const SITE_PERMISSIONS_FILE = 'site-permissions.json';

function popupPairKey(openerHost: string, destHost: string): string {
  return `${openerHost}>${destHost}`;
}

function getAllowlist(fileName: string): string[] {
  try {
    const allowlistPath = path.join(app.getPath('userData'), fileName);
    if (fs.existsSync(allowlistPath)) {
      const parsed = JSON.parse(fs.readFileSync(allowlistPath, 'utf8'));
      if (Array.isArray(parsed)) return parsed.filter((d: any) => typeof d === 'string');
    }
  } catch (error) {
    console.error(`Error reading ${fileName}:`, error);
  }
  return [];
}

function addToAllowlist(fileName: string, key: string) {
  try {
    const list = getAllowlist(fileName);
    if (!list.includes(key)) {
      list.push(key);
      const allowlistPath = path.join(app.getPath('userData'), fileName);
      fs.writeFileSync(allowlistPath, JSON.stringify(list, null, 2));
    }
  } catch (error) {
    console.error(`Error writing ${fileName}:`, error);
  }
}

function clearAllowlist(fileName: string): number {
  try {
    const removed = getAllowlist(fileName).length;
    const allowlistPath = path.join(app.getPath('userData'), fileName);
    if (fs.existsSync(allowlistPath)) fs.unlinkSync(allowlistPath);
    return removed;
  } catch (error) {
    console.error(`Error clearing ${fileName}:`, error);
    return 0;
  }
}

// IPC handlers for the pop-up allowlist
ipcMain.handle('get-popup-allowlist-count', () => getAllowlist(POPUP_ALLOWLIST_FILE).length);
ipcMain.handle('clear-popup-allowlist', () => clearAllowlist(POPUP_ALLOWLIST_FILE));

// IPC handlers for microphone, camera and clipboard permissions
const getAllowedSitePermissions = () =>
  new Set([...sessionAllowedSitePermissions, ...getAllowlist(SITE_PERMISSIONS_FILE)]);

ipcMain.handle('get-site-permission-count', () => getAllowedSitePermissions().size);
ipcMain.handle('clear-site-permissions', () => {
  const removed = getAllowedSitePermissions().size;
  sessionAllowedSitePermissions.clear();
  sessionDeclinedSitePermissions.clear();
  clearAllowlist(SITE_PERMISSIONS_FILE);
  return removed;
});

// IPC handlers for settings
ipcMain.handle('get-settings', () => {
  return getStoredSettings();
});

ipcMain.handle('set-settings', (_event: any, settings: any) => {
  setStoredSettings(settings);
  return true;
});

ipcMain.handle('show-window', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.setSkipTaskbar(false);
    mainWindow.show();
    mainWindow.focus();
  }
});

ipcMain.handle('is-window-visible', () => {
  return !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible();
});

/**
 * Chromium encrypts a cookie only when it is written, so logins saved by versions
 * without cookie encryption would stay readable on disk. Rewrites them once.
 * Uses the DevTools protocol because session.cookies does not expose a cookie's
 * partition, and re-saving without it would create a second, wider cookie.
 * (Network.*, not Storage.*: the latter reads the default session's cookies.)
 */
async function encryptStoredCookies() {
  const userDataPath = app.getPath('userData');
  const markerPath = path.join(userDataPath, 'cookies-encrypted');
  if (fs.existsSync(markerPath)) return;

  const partitionFolder = PROVIDER_PARTITION.replace('persist:', '');
  if (!fs.existsSync(path.join(userDataPath, 'Partitions', partitionFolder, 'Network', 'Cookies'))) {
    // Fresh install: nothing was saved unencrypted
    fs.mkdirSync(userDataPath, { recursive: true });
    fs.writeFileSync(markerPath, '');
    return;
  }

  const view = new WebContentsView({ webPreferences: { partition: PROVIDER_PARTITION } });
  try {
    await view.webContents.loadURL('about:blank');
    view.webContents.debugger.attach('1.3');
    const { cookies } = await view.webContents.debugger.sendCommand('Network.getAllCookies');
    for (const cookie of cookies) {
      if (cookie.session) continue; // Never written to disk
      // size and session are read-only; passing a domain would turn a host-only
      // cookie into a subdomain-wide one.
      const { size: _size, session: _session, domain, ...rest } = cookie;
      const isHostOnly = !domain.startsWith('.');
      try {
        await view.webContents.debugger.sendCommand('Network.setCookies', {
          cookies: [{
            ...rest,
            url: `${cookie.secure ? 'https' : 'http'}://${domain.replace(/^\./, '')}${cookie.path}`,
            ...(isHostOnly ? {} : { domain }),
          }],
        });
      } catch {
        console.warn('Could not re-save a stored cookie; it stays as it was until its site renews it');
      }
    }
    await session.fromPartition(PROVIDER_PARTITION).cookies.flushStore();
    fs.writeFileSync(markerPath, '');
  } finally {
    view.webContents.close();
  }
}

// Autostart functionality for Windows
function setAutoStart(enabled: boolean) {
  if (process.platform !== 'win32') return;
  if (!app.isPackaged) {
    // From source there is no dev server at login, so the app could not load.
    throw new Error('Autostart is only available in the installed app');
  }
  app.setLoginItemSettings({
    openAtLogin: enabled,
    name: 'AI Gate',
    path: process.execPath,
    args: ['--hidden'],
  });
}

ipcMain.handle('set-autostart', (_event: any, enabled: boolean) => {
  setAutoStart(enabled);
  return true;
});

// Synchronous IPC for app version — called from preload before the renderer is ready
ipcMain.on('get-app-version', (event: any) => {
  event.returnValue = app.getVersion();
});

ipcMain.on('set-shortcut-config', (_event: any, shortcuts: ShortcutIpcConfig[]) => {
  global.shortcutConfig = Array.isArray(shortcuts) ? shortcuts : [];
  clearShortcutPrefix();
});

ipcMain.on('set-shortcut-recording-active', (_event: any, isActive: boolean) => {
  global.shortcutRecordingActive = isActive;
  if (isActive) clearShortcutPrefix();
});

app.whenReady().then(async () => {
  providerContextMenu = await loadProviderContextMenu();

  // Register the web-contents listener BEFORE createWindow so it catches the
  // main BrowserWindow's webContents (created synchronously inside createWindow).
  app.on('web-contents-created', (_: any, contents: any) => {
    contents.on('input-event', (_event: any, input: any) => userGestures.record(contents, input.type));
    contents.on('before-input-event', (event: any, input: any) => {
      // Enter can follow a link; ordinary typing must not let a page open one
      if (input.type === 'keyDown' && input.key === 'Enter') userGestures.record(contents, 'enterKey');
      handleShortcutInput(event, input);
    });
    contents.on('will-attach-webview', (event: any, webPreferences: any, params: any) => {
      if (!isAllowedProviderUrl(params.src) || params.partition !== PROVIDER_PARTITION) {
        console.warn('Blocked a webview with a disallowed address or session');
        event.preventDefault();
        return;
      }
      delete webPreferences.preload;
      webPreferences.nodeIntegration = false;
      webPreferences.nodeIntegrationInSubFrames = false;
      webPreferences.nodeIntegrationInWorker = false;
      webPreferences.contextIsolation = true;
      webPreferences.sandbox = true;
      webPreferences.webSecurity = true;
    });
    installProviderContextMenu(contents);

    // Route Ctrl+scroll zoom gestures on webviews through the existing zoom system
    if (contents.getType?.() === 'webview') {
      contents.on('zoom-changed', (_: any, zoomDirection: string) => {
        sendShortcutPayload({ type: 'action', shortcutId: `browser-zoom-${zoomDirection}` });
      });
    }

    const contentsType = contents.getType?.();

    // A page may only hand a link to the user's browser right after a click, tap or Enter.
    const openExternalAfterGesture = (url: string) => {
      if (userGestures.consume(contents)) shell.openExternal(url);
    };

    contents.setWindowOpenHandler(({ url }: { url: string }) => {
      if (contentsType === 'window') {
        // Sign-in windows (createWindow replaces this handler for the main app window)
        if (ALLOWED_OPEN_SCHEMES.some(s => url.toLowerCase().startsWith(s))) openExternalAfterGesture(url);
        return { action: 'deny' };
      }
      const route = getProviderPopupRoute(url);
      if (route !== 'in-app') {
        if (route === 'external') openExternalAfterGesture(url);
        return { action: 'deny' };
      }
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          show: false,
          width: 520,
          height: 720,
          title: 'Sign in',
          autoHideMenuBar: true,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            partition: PROVIDER_PARTITION,
          },
        },
      };
    });

    contents.on('did-create-window', (newWin: any, details: any) => {
      const url = details.url || newWin.webContents?.getURL?.() || '';
      try { newWin.hide(); } catch {}
      if (!ALLOWED_OPEN_SCHEMES.some(s => url.toLowerCase().startsWith(s))) {
        newWin.close();
        return;
      }
      const openerHost = (() => {
        try { return new URL(contents.getURL?.() || '').hostname; } catch { return ''; }
      })();
      const destHost = (() => {
        try { return new URL(url).hostname; } catch { return ''; }
      })();
      const pairKey = (openerHost && destHost) ? popupPairKey(openerHost, destHost) : '';

      // Skip the prompt for opener→destination pairs the user previously chose to always allow.
      if (pairKey && getAllowlist(POPUP_ALLOWLIST_FILE).includes(pairKey)) {
        newWin.show();
        return;
      }

      const parent = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow : undefined;
      // Native dialogs don't break long unbroken strings, so hard-wrap the URL with newlines
      const wrappableUrl = url.replace(/(.{64})/g, '$1\n');
      const opts = {
        type: 'question' as const,
        title: 'Allow pop-up?',
        message: `${openerHost || 'A page'} wants to open a pop-up window`,
        detail: `Destination:\n${wrappableUrl}`,
        buttons: ['Allow', 'Always Allow', 'Decline'],
        defaultId: 0,
        cancelId: 2,
      };
      (parent ? dialog.showMessageBox(parent, opts) : dialog.showMessageBox(opts)).then(({ response }: { response: number }) => {
        if (response === 0) {
          newWin.show();
        } else if (response === 1) {
          if (pairKey) addToAllowlist(POPUP_ALLOWLIST_FILE, pairKey);
          newWin.show();
        } else {
          newWin.close();
        }
      });
    });
  });

  await encryptStoredCookies().catch((error: any) => console.error('Error encrypting stored cookies:', error));

  createWindow();
  if (!isE2E) createTray();
});

app.on('window-all-closed', () => {
  // Don't quit the app when all windows are closed - keep it running in the tray
  // Only quit on macOS when the user explicitly quits
  if (process.platform === 'darwin') {
    app.quit();
  }
  // On Windows and Linux, keep the app running in the system tray
});

app.on('before-quit', () => {
  global.isQuiting = true;
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});


export {};
