// Headless browser that renders the scene and streams JPEG frames back over WS /frames.
// A normal browser tab would stop rendering when minimised or covered by Mission Planner,
// so we drive our own background Chrome (or Edge) through playwright-core.

import { chromium } from 'playwright-core';

const CHANNELS = ['chrome', 'msedge', 'chromium']; // 'chromium' only if downloaded by Playwright

const BROWSER_ARGS = [
  // Keep rendering at full speed even though nobody looks at this browser.
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  // Use the real GPU when the driver is "blocklisted"; allow CPU WebGL as a last resort.
  '--ignore-gpu-blocklist',
  '--enable-gpu',
  '--enable-unsafe-swiftshader',
  ...(process.platform === 'win32' ? ['--use-angle=d3d11'] : []),
  '--mute-audio',
  '--no-first-run',
];

export class Renderer {
  /**
   * @param {object} o
   * @param {string} o.url              page to open, e.g. http://127.0.0.1:8090/?headless=1
   * @param {number} o.width
   * @param {number} o.height
   * @param {string} [o.executablePath] explicit browser binary (overrides channels)
   * @param {() => number} [o.lastFrameAt]  Date.now() of the last frame received (watchdog)
   * @param {(msg: string) => void} [o.log]
   */
  constructor({ url, width, height, executablePath, lastFrameAt = () => 0, log = console.log }) {
    Object.assign(this, { url, width, height, executablePath, lastFrameAt, log });
    this.browser = null;
    this.stopping = false;
    this.restarts = 0;
    this.gpu = null;
  }

  async start() {
    this.stopping = false;
    this._launchedAt = Date.now();
    await this._launch();
    // Watchdog: if frames stop for 10 s (hung page, lost GPU context...), restart everything.
    this._watchdog = setInterval(() => {
      if (!this.browser || this._restarting) return;
      const since = Date.now() - Math.max(this.lastFrameAt(), this._launchedAt);
      if (since > 10_000) this._restart('no frames for 10 s');
    }, 2000);
    this._watchdog.unref();
  }

  async _openBrowser() {
    const common = { headless: true, args: BROWSER_ARGS, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false };
    if (this.executablePath) {
      return { browser: await chromium.launch({ ...common, executablePath: this.executablePath }), name: this.executablePath };
    }
    const errors = [];
    for (const channel of CHANNELS) {
      try {
        return { browser: await chromium.launch({ ...common, channel }), name: channel };
      } catch (e) {
        errors.push(`${channel}: ${String(e.message).split('\n')[0]}`);
      }
    }
    throw new Error(`could not start Chrome or Edge.\n  ${errors.join('\n  ')}\n` +
      '  Install Google Chrome or Microsoft Edge, or pass --browser <path to chrome executable>.');
  }

  async _launch() {
    const { browser, name } = await this._openBrowser();
    this.browser = browser;
    this._launchedAt = Date.now();
    this.log(`headless browser started: ${name} ${browser.version()}`);

    // Only the *current* browser triggers a restart; one we closed ourselves does not.
    browser.on('disconnected', () => {
      if (this.browser !== browser) return;
      this.browser = null;
      if (!this.stopping) this._restart('browser exited');
    });

    let gpu;
    try {
      const page = await browser.newPage({ viewport: { width: this.width, height: this.height }, deviceScaleFactor: 1 });
      page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') this.log(`[page ${m.type()}] ${m.text()}`); });
      page.on('pageerror', (e) => this.log(`[page error] ${e.message}`));
      page.on('crash', () => { if (!this.stopping && this.browser === browser) this._restart('page crashed'); });

      this.page = page; // for diagnostics (page.evaluate)
      await page.goto(this.url);
      // main.js puts the WebGL renderer string on window.__gpu after creating the context.
      gpu = await page.waitForFunction(() => window.__gpu, null, { timeout: 20_000 }).then((h) => h.jsonValue());
    } catch (e) {
      this.browser = null;
      await browser.close().catch(() => {});
      throw e;
    }
    this.gpu = gpu;
    this.log(`GPU: ${gpu.renderer} (${gpu.vendor})`);
    if (/swiftshader|llvmpipe|software|basic render/i.test(`${gpu.renderer} ${gpu.vendor}`)) {
      this.log('WARNING: rendering on the CPU (software WebGL). Frame rate may be low; try --size 640x360.');
    }
  }

  async _restart(reason) {
    if (this._restarting || this.stopping) return;
    this._restarting = true;
    this.restarts++;
    this.log(`restarting headless browser: ${reason}`);
    const old = this.browser;
    this.browser = null;
    await old?.close().catch(() => {});
    while (!this.stopping) {
      try {
        await this._launch();
        break;
      } catch (e) {
        this.log(`browser restart failed: ${e.message}`);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    this._restarting = false;
  }

  async stop() {
    this.stopping = true;
    clearInterval(this._watchdog);
    const b = this.browser;
    this.browser = null;
    await b?.close().catch(() => {});
  }
}
