import fs from 'node:fs/promises';
import path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { test, expect } from '../fixtures/electronApp';
import { createUserGestureTracker, describeSitePermissionRequest, isAllowedProviderUrl } from '../../electron/providerSecurity';
import { isWebUrl } from '../../src/lib/toolUrl';

const SITE = 'https://site.test';

/** Serves fake HTTPS sites in-process and records prompts and external links instead of showing them. */
async function stubOutsideWorld(electronApp: ElectronApplication, dialogResponse: number) {
  await electronApp.evaluate(({ dialog, session, shell }, response) => {
    const state = { externalUrls: [] as string[], prompts: [] as string[], response };
    (globalThis as any).e2eState = state;
    shell.openExternal = async (url: string) => { state.externalUrls.push(url); };
    dialog.showMessageBox = (async (...args: any[]) => {
      state.prompts.push(args[args.length - 1].message);
      return { response: state.response, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
    session.fromPartition('persist:webtool').protocol.handle('https', () =>
      new Response('<title>site</title><button>site</button>', { headers: { 'content-type': 'text/html' } }));
  }, dialogResponse);
}

const readState = (electronApp: ElectronApplication) =>
  electronApp.evaluate(() => (globalThis as any).e2eState as { externalUrls: string[]; prompts: string[] });

/** Adds a provider-style webview; resolves to false when the app refuses to create it. */
const addWebview = (page: Page, id: string, src: string, attributes: Record<string, string> = {}) =>
  page.evaluate(({ id, src, attributes }) => new Promise<boolean>(resolve => {
    const webview = document.createElement('webview') as any;
    const allAttributes = { id, partition: 'persist:webtool', allowpopups: 'true', ...attributes };
    for (const [name, value] of Object.entries(allAttributes)) webview.setAttribute(name, value);
    webview.style.cssText = 'position:fixed;inset:0;width:300px;height:200px;z-index:9999';
    webview.addEventListener('dom-ready', () => resolve(true), { once: true });
    webview.src = src;
    document.body.append(webview);
    setTimeout(() => resolve(false), 3000);
  }), { id, src, attributes });

const runInWebview = (page: Page, id: string, code: string) =>
  page.evaluate(({ id, code }) => (document.getElementById(id) as any).executeJavaScript(code), { id, code });

/** Sends a real click to the fake site. */
const clickSite = (electronApp: ElectronApplication) =>
  electronApp.evaluate(async ({ webContents }, site) => {
    const contents = webContents.getAllWebContents().find(c => c.getType() === 'webview' && c.getURL().startsWith(site))!;
    contents.sendInputEvent({ type: 'mouseDown', x: 20, y: 20, button: 'left', clickCount: 1 });
    contents.sendInputEvent({ type: 'mouseUp', x: 20, y: 20, button: 'left', clickCount: 1 });
    await new Promise(resolve => setTimeout(resolve, 200));
  }, SITE);

const REQUEST_MEDIA = `navigator.mediaDevices.getUserMedia({ audio: true, video: true })
  .then(stream => { stream.getTracks().forEach(track => track.stop()); return 'granted'; }, error => error.name)`;
const MIC_STATE = `navigator.permissions.query({ name: 'microphone' }).then(status => status.state)`;

test('a site cannot use the microphone or camera when the user declines', async ({ appPage, electronApp }) => {
  await stubOutsideWorld(electronApp, 2);
  expect(await addWebview(appPage, 'site', SITE)).toBe(true);

  expect(await runInWebview(appPage, 'site', MIC_STATE)).not.toBe('granted');
  expect(await runInWebview(appPage, 'site', REQUEST_MEDIA)).toBe('NotAllowedError');
  expect(await runInWebview(appPage, 'site', REQUEST_MEDIA)).toBe('NotAllowedError');

  // Asked once; the second try had no click behind it, so it is refused silently.
  expect((await readState(electronApp)).prompts).toEqual([
    'https://site.test wants to use your microphone and use your camera',
  ]);

  await clickSite(electronApp);
  await runInWebview(appPage, 'site', REQUEST_MEDIA);
  expect((await readState(electronApp)).prompts).toHaveLength(2);
});

test('an allowed site keeps access without unlocking others, and can be reset', async ({ appPage, electronApp }) => {
  await stubOutsideWorld(electronApp, 1);
  expect(await addWebview(appPage, 'site', SITE)).toBe(true);
  expect(await runInWebview(appPage, 'site', REQUEST_MEDIA)).toBe('granted');
  expect(await runInWebview(appPage, 'site', REQUEST_MEDIA)).toBe('granted');
  expect((await readState(electronApp)).prompts).toHaveLength(1);
  expect(await runInWebview(appPage, 'site', MIC_STATE)).toBe('granted');

  expect(await addWebview(appPage, 'other', 'https://other.test')).toBe(true);
  expect(await runInWebview(appPage, 'other', MIC_STATE)).not.toBe('granted');

  expect(await appPage.evaluate(() => window.electronAPI!.getSitePermissionCount())).toBe(2);
  expect(await appPage.evaluate(() => window.electronAPI!.clearSitePermissions())).toBe(2);
  expect(await runInWebview(appPage, 'site', MIC_STATE)).not.toBe('granted');
});

test('a site cannot read the clipboard without asking', async ({ appPage, electronApp }) => {
  await stubOutsideWorld(electronApp, 2);
  expect(await addWebview(appPage, 'site', SITE)).toBe(true);
  await clickSite(electronApp);
  const result = await runInWebview(appPage, 'site', `window.focus(); navigator.clipboard.readText().then(() => 'read', error => error.name)`);
  expect(result).toBe('NotAllowedError');
  expect((await readState(electronApp)).prompts).toEqual(['https://site.test wants to read your clipboard']);
});

test('a site can open the external browser only once per click', async ({ appPage, electronApp }) => {
  await stubOutsideWorld(electronApp, 2);
  expect(await addWebview(appPage, 'site', SITE)).toBe(true);
  const openThree = `for (let i = 0; i < 3; i++) window.open('https://link' + i + '.test/'); 1`;

  await runInWebview(appPage, 'site', openThree);
  await appPage.waitForTimeout(500);
  expect((await readState(electronApp)).externalUrls).toEqual([]);

  await clickSite(electronApp);
  await runInWebview(appPage, 'site', openThree);
  await expect.poll(async () => (await readState(electronApp)).externalUrls).toEqual(['https://link0.test/']);
});

test('refuses webviews for local files, other sessions and Node access', async ({ appPage, electronApp }) => {
  await stubOutsideWorld(electronApp, 2);
  const file = process.platform === 'win32' ? 'file:///C:/Windows/win.ini' : 'file:///etc/hosts';
  expect(await addWebview(appPage, 'file', file)).toBe(false);
  expect(await addWebview(appPage, 'session', SITE, { partition: 'persist:other' })).toBe(false);

  expect(await addWebview(appPage, 'node', SITE, {
    nodeintegration: '',
    webpreferences: 'nodeIntegration=yes,nodeIntegrationInWorker=yes,contextIsolation=no,sandbox=no',
  })).toBe(true);
  expect(await runInWebview(appPage, 'node', '[typeof require, typeof process]')).toEqual(['undefined', 'undefined']);
  expect(await runInWebview(appPage, 'node', `new Promise(resolve => {
    const worker = new Worker(URL.createObjectURL(new Blob(['postMessage(typeof require)'])));
    worker.onmessage = event => resolve(event.data);
  })`)).toBe('undefined');
});

test('saves login cookies encrypted', async ({ electronApp, appPage }) => {
  const marker = 'E2E-SESSION-MARKER';
  await appPage.waitForLoadState();
  const userDataDir = await electronApp.evaluate(async ({ app, session }, value) => {
    const { cookies } = session.fromPartition('persist:webtool');
    await cookies.set({
      url: 'https://site.test', name: 'session', value, secure: true, expirationDate: Date.now() / 1000 + 86400,
    });
    await cookies.flushStore();
    return app.getPath('userData');
  }, marker);

  // The cookie database is locked while the app runs, so read it afterwards.
  await electronApp.close();
  const cookieFile = await fs.readFile(path.join(userDataDir, 'Partitions', 'webtool', 'Network', 'Cookies'));
  expect(cookieFile.includes('site.test')).toBe(true);
  expect(cookieFile.includes(marker)).toBe(false);
});

test('accepts only web addresses for tools', () => {
  for (const url of ['https://chatgpt.com', 'http://localhost:3000']) {
    expect(isWebUrl(url)).toBe(true);
    expect(isAllowedProviderUrl(url)).toBe(true);
  }
  for (const url of ['file:///C:/Windows/win.ini', 'javascript:alert(1)', 'data:text/html,hi', 'chatgpt.com']) {
    expect(isWebUrl(url)).toBe(false);
    expect(isAllowedProviderUrl(url)).toBe(false);
  }
});

test('a click expires and pays for one link', () => {
  let time = 0;
  const gestures = createUserGestureTracker(() => time);
  const page = {};
  gestures.record(page, 'mouseMove');
  expect(gestures.consume(page)).toBe(false);
  gestures.record(page, 'mouseDown');
  expect(gestures.consume(page)).toBe(true);
  expect(gestures.consume(page)).toBe(false);
  gestures.record(page, 'mouseDown');
  time = 5001;
  expect(gestures.consume(page)).toBe(false);
  expect(describeSitePermissionRequest(SITE, ['clipboard-read'])).toBe('https://site.test wants to read your clipboard');
});
