import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function realEarthHourStamp(now) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}.${pad(now.getUTCHours())}0000`;
}

const FIXTURE_MS = Date.now();
const REAL_EARTH_STAMP = realEarthHourStamp(new Date(FIXTURE_MS));
const PINNED_MET11 = `Met11-SEVIRI-FD-BAND09-enh_${REAL_EARTH_STAMP.slice(0, 8)}_${REAL_EARTH_STAMP.slice(9)}`;

function pinnedImage(url) {
  return url.includes('/api/image') && url.includes(`products=${PINNED_MET11}`);
}

function fulfillLatest(url) {
  const product = new URL(url).searchParams.get('products') ?? '';
  return Buffer.from(JSON.stringify({ [product]: REAL_EARTH_STAMP })).toString('base64');
}

const require = createRequire(resolve(dirname(fileURLToPath(import.meta.url)), '../../../../frontend/package.json'));
const { webkit } = require('playwright');
const evidence = { intercepted: 0, peakPending: 0, pendingAtClose: [], requests: [] };
const pending = new Set();
const save = () => {
  if (process.env.OPD_VERIFY_HANG_EVIDENCE) writeFileSync(process.env.OPD_VERIFY_HANG_EVIDENCE, JSON.stringify(evidence, null, 2));
};
const hold = (request) => {
  pending.add(request);
  evidence.intercepted += 1;
  evidence.peakPending = Math.max(evidence.peakPending, pending.size);
  evidence.requests.push(request.url());
  save();
};
const launch = webkit.launch.bind(webkit);
webkit.launch = async (...args) => {
  const browser = await launch(...args);
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...contextArgs) => {
    const context = await newContext(...contextArgs);
    const newPage = context.newPage.bind(context);
    context.newPage = async (...pageArgs) => {
      const page = await newPage(...pageArgs);
      await page.addInitScript((fixed) => {
        const NativeDate = Date;
        function FrozenDate(...args) {
          const called = args.length === 0 ? [fixed] : args;
          return Reflect.construct(NativeDate, called, new.target ?? NativeDate);
        }
        FrozenDate.now = () => fixed;
        FrozenDate.parse = NativeDate.parse;
        FrozenDate.UTC = NativeDate.UTC;
        FrozenDate.prototype = NativeDate.prototype;
        window.Date = FrozenDate;
      }, FIXTURE_MS);
      page.on('requestfinished', (request) => pending.delete(request));
      page.on('requestfailed', (request) => pending.delete(request));
      await page.route(/^https:\/\/realearth\.ssec\.wisc\.edu\//, (route) => {
        const url = route.request().url();
        if (url.includes('/api/latest')) {
          const product = new URL(url).searchParams.get('products') ?? '';
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers: { 'access-control-allow-origin': '*' },
            body: JSON.stringify({ [product]: REAL_EARTH_STAMP }),
          });
        }
        if (!pinnedImage(url)) return route.continue();
        hold(route.request());
        return new Promise(() => {});
      });
      return page;
    };
    const close = context.close.bind(context);
    context.close = async (...closeArgs) => {
      evidence.pendingAtClose.push(pending.size);
      save();
      return close(...closeArgs);
    };
    return context;
  };
  return browser;
};

const NativeWebSocket = globalThis.WebSocket;
globalThis.WebSocket = class extends NativeWebSocket {
  constructor(...args) {
    super(...args);
    this.hangEnabled = false;
    this.heldRequests = new Map();
    this.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.method === 'Fetch.requestPaused') {
        const url = message.params.request.url;
        const requestId = message.params.requestId;
        if (url.includes('/api/latest')) {
          super.send(JSON.stringify({
            id: -2,
            method: 'Fetch.fulfillRequest',
            params: {
              requestId,
              responseCode: 200,
              responseHeaders: [
                { name: 'content-type', value: 'application/json' },
                { name: 'access-control-allow-origin', value: '*' },
              ],
              body: fulfillLatest(url),
            },
          }));
          return;
        }
        if (!pinnedImage(url)) {
          super.send(JSON.stringify({ id: -3, method: 'Fetch.continueRequest', params: { requestId } }));
          return;
        }
        const request = { url: () => url };
        this.heldRequests.set(message.params.networkId, request);
        hold(request);
      }
      if (['Network.loadingFinished', 'Network.loadingFailed'].includes(message.method)) {
        pending.delete(this.heldRequests.get(message.params.requestId));
      }
    });
  }
  send(data) {
    const command = JSON.parse(data);
    if (!this.hangEnabled && ['Network.enable', 'Page.enable'].includes(command.method)) {
      this.hangEnabled = true;
      super.send(JSON.stringify({ id: -1, method: 'Fetch.enable', params: { patterns: [{ urlPattern: 'https://realearth.ssec.wisc.edu/*', requestStage: 'Request' }] } }));
    }
    return super.send(data);
  }
  close(...args) {
    evidence.pendingAtClose.push(pending.size);
    save();
    return super.close(...args);
  }
};
