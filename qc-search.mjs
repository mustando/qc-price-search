// Quick-commerce price comparison for your area (set in settings.json).
//   First time:  node qc-search.mjs --setup      -> set your location in every tab, then close the browser
//   Search:      node qc-search.mjs "amul butter 500g"   (several: "amul butter 500g, haldi 200 gm")
//   Several of one: node qc-search.mjs "amul milk 1 l x3"
//   Search page: node qc-search.mjs --ui                 -> search box with suggestions, in Chrome
//   Phone:       node qc-search.mjs --phone              -> the same pages for your phone, through Tailscale (Phone-Setup.ps1)
import { chromium } from 'playwright';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { cartChange, cartFor, emptyCart, showCart, totalWrong } from './carts.mjs';
import { awake, newTab, parseBill, parseOffers, readBanners, sensible } from './offers.mjs';
import { ADDRESS, LOCATION } from './settings.mjs';

// Paths are relative to this script, so the desktop shortcut works from anywhere.
const PROFILE_DIR = resolve(import.meta.dirname, 'chrome-profile');
const RESULTS_DIR = resolve(import.meta.dirname, 'results');
const SETUP_MARKER = join(PROFILE_DIR, '.setup-done');
const MAX_PER_PLATFORM = 8;

// Your cards and the offers to apply (edit them on the search page; saved in wallet.json).
// Card rates are the card's own cashback/rewards in %, with an optional higher rate on one app.
// Offers: app ('Any' = every app), bank (blank = a coupon anyone can use), kind 'pct' or 'flat',
// value, min cart value, max discount (0 = no cap).
const WALLET_FILE = resolve(import.meta.dirname, 'wallet.json');
const DEFAULT_WALLET = { cards: [], offers: [] };
const loadWallet = () => { try { return JSON.parse(readFileSync(WALLET_FILE, 'utf8')); } catch { return DEFAULT_WALLET; } };
const saveWallet = w => writeFileSync(WALLET_FILE, JSON.stringify(w, null, 2));
// Keeps only well-formed cards and offers (the search page sends what you typed).
function cleanWallet(w) {
  const num = v => Math.max(0, +v || 0);
  return {
    cards: (w?.cards || []).filter(c => String(c.name || '').trim()).map(c => ({
      name: String(c.name).trim().slice(0, 60), rate: num(c.rate), note: String(c.note || '').slice(0, 160),
      type: c.type === 'debit' ? 'debit' : 'credit',
      special: c.special?.app ? { app: String(c.special.app), rate: num(c.special.rate) } : null })),
    offers: (w?.offers || []).filter(o => num(o.value) > 0).map(o => ({
      app: String(o.app || 'Any'), bank: String(o.bank || '').trim().slice(0, 30), kind: o.kind === 'flat' ? 'flat' : 'pct',
      cardType: ['credit', 'debit'].includes(o.cardType) ? o.cardType : '',
      value: num(o.value), min: num(o.min), max: num(o.max), text: String(o.text || '').slice(0, 160), from: String(o.from || 'you').slice(0, 30) })),
  };
}
// Saves the cards & offers sent from the search page. Offers marked as used stay marked: that is done on the results page.
const storeWallet = sent => { const w = { ...cleanWallet(sent), used: loadWallet().used }; saveWallet(w); return w; };
// Which card and offers make a cart cheapest, and what tells two carts apart: shared with the results page, so both always agree.
const PAY = readFileSync(resolve(import.meta.dirname, 'pay.js'), 'utf8');
const { payBest, cartOf, usedKeys } = new Function(`${PAY}\nreturn { payBest, cartOf, usedKeys };`)();

const readJson = (file, otherwise) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return otherwise; } };
const dayOf = t => new Date(t).toLocaleDateString('en-CA'); // 2026-12-16, in local time
// A request's body (up to 5 MB), and the JSON in it ({} if there is none).
const bodyOf = req => new Promise(done => { let b = ''; req.on('data', c => { if (b.length < 5e6) b += c; }); req.on('end', () => done(b)); });
const jsonOf = req => bodyOf(req).then(b => JSON.parse(b) ?? {}).catch(() => ({}));

// Prices seen in past searches: { "app|name|size": [["2026-12-08", 324], ...] }, one a day, newest last.
const HISTORY_FILE = resolve(import.meta.dirname, 'price-history.json');
const productKey = (app, x) => `${app}|${x.name}|${x.qty}`.toLowerCase();
function addPrices(history, items, day) {
  for (const { results } of items) for (const [app, list] of Object.entries(results)) {
    if (!Array.isArray(list)) continue;
    for (const x of list) {
      if (x.status !== 'available') continue;
      const key = productKey(app, x), days = (history[key] || []).filter(([d]) => d !== day);
      history[key] = [...days, [day, x.price]].sort((a, b) => (a[0] < b[0] ? -1 : 1)).slice(-60);
    }
  }
  return history;
}
function loadHistory() {
  const saved = readJson(HISTORY_FILE, null);
  if (saved) return saved;
  const history = {}; // the first time: start from the searches already saved
  let files = [];
  try { files = readdirSync(RESULTS_DIR).filter(f => f.endsWith('.json')); } catch {}
  for (const f of files) {
    const data = readJson(join(RESULTS_DIR, f), null);
    if (data) addPrices(history, data.items || [data], dayOf(statSync(join(RESULTS_DIR, f)).mtimeMs));
  }
  return history;
}
// What a product cost on earlier days: { low, lowOn, last, lastOn }, or null if it wasn't seen before today.
function pastPrice(history, app, x) {
  const days = (history[productKey(app, x)] || []).filter(([d]) => d < dayOf(Date.now()));
  if (!days.length) return null;
  const low = days.reduce((a, b) => (b[1] <= a[1] ? b : a)), last = days.at(-1);
  return { low: low[1], lowOn: low[0], last: last[1], lastOn: last[0] };
}

// Delivery and other fees read from real carts: { app: [{ items, fees, minOrder, day }] }. Apps show a fee only for the
// cart you have, so these tell what a smaller cart (half of a split order) would cost.
const FEES_FILE = resolve(import.meta.dirname, 'fees-seen.json');
function saveFee(app, bill) {
  const seen = readJson(FEES_FILE, {});
  seen[app] = [...(seen[app] || []).filter(f => f.items !== bill.items), { items: bill.items, fees: bill.fees, minOrder: bill.minOrder, day: dayOf(Date.now()) }].slice(-40);
  writeFileSync(FEES_FILE, JSON.stringify(seen));
}

// Each app's offers as last read, so that the cheapest app can be estimated before anything is in a cart:
// { app: { stack, offers: [{ ...offer, day: last seen, minDay }] } }. Not seen for a week = forgotten.
const OFFERS_FILE = resolve(import.meta.dirname, 'offers-seen.json');
const weekAgo = () => dayOf(Date.now() - 7 * 24 * 3600 * 1000);
// `from`: 'cart' or 'home page', where this list was read. It replaces what was read there before, except for offers that a cart
// shows only at some sizes. An empty list changes nothing: the page with the offers may not have opened.
function saveOffers(app, from, list, stack) {
  if (!list.length) return;
  const seen = readJson(OFFERS_FILE, {}), today = dayOf(Date.now()), sort = o => JSON.stringify([o.from, o.bank, o.cardType, o.kind, o.value, o.max]);
  const old = (seen[app]?.offers || []).filter(o => o.day >= weekAgo()), now = new Map();
  for (const o of list) {
    // Some products don't count towards an offer's minimum, so the same offer asks more of some carts: keep the lowest.
    const x = [now.get(sort(o)), old.find(y => sort(y) === sort(o) && y.minDay >= weekAgo())].filter(Boolean).reduce((a, b) => (b.min < a.min ? b : a), { min: o.min, minDay: today });
    now.set(sort(o), { ...o, min: x.min, minDay: x.minDay, day: today });
  }
  const kept = old.filter(o => !now.has(sort(o)) && (o.from !== from || (from === 'cart' && (o.promo || o.most))));
  seen[app] = { stack: stack ?? seen[app]?.stack ?? false, offers: [...now.values(), ...kept] };
  writeFileSync(OFFERS_FILE, JSON.stringify(seen));
}
// The remembered offers that can count today.
function knownOffers() {
  const weekday = new Date().toLocaleDateString('en-US', { weekday: 'long' }).toLowerCase();
  return Object.fromEntries(Object.entries(readJson(OFFERS_FILE, {})).map(([app, x]) =>
    [app, { ...x, offers: x.offers.filter(o => o.day >= weekAgo() && (!o.days || o.days.includes(weekday))
      && !(o.promo && o.from === 'home page' && String(sensible(o.value, o.min)) !== String([o.value, o.min]))) }])); // remembered from a misread banner
}

// When an app would deliver: { text, mins, late } from its own words ("12 MINS", "Delivery in 2 days or more", "Closed") or from
// a time, or null when it doesn't say. Late = more than an hour from the search, shown in red. `before` goes in front of a time.
function deliveryAt(said, before = '') {
  let at = said, exact = true, later = '';
  if (!(said instanceof Date)) {
    if (/closed/i.test(said || '')) return { text: 'closed now', mins: 24 * 60, late: true };
    const m = String(said || '').match(/(\d+)\s*(?:(?:-|–|to)\s*(\d+)\s*)?(min|hr|hour|day)/i);
    if (!m) return null;
    const unit = { min: 1, day: 24 * 60 }[m[3].toLowerCase()] || 60, mins = +(m[2] || m[1]) * unit;
    if (mins <= 60) return { text: unit === 1 ? `${m[1]}${m[2] ? '–' + m[2] : ''} mins` : `${mins} mins`, mins, late: false };
    at = new Date(Date.now() + mins * 60000);
    exact = unit < 24 * 60;
    if (/or more/i.test(said)) later = ' or later';
  }
  const mins = Math.max(1, Math.round((at - Date.now()) / 60000));
  if (Number.isNaN(mins)) return null;
  const days = Math.round((new Date(at).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / (24 * 3600 * 1000));
  // An app that names a day further off (JioMart) shows only the date, so no time is given for it.
  const text = !before && mins <= 60 ? `${mins} mins`
    : days < 2 ? `${days ? 'tomorrow' : 'today'}${exact ? ', ' + at.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }) : ''}`
    : at.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
  return { text: before + text + later, mins, late: mins > 60 };
}
const oneSpace = s => s.replace(/\s+/g, ' ').trim().toLowerCase();

// Edit these if a platform changes its search URL.
// `hears(answer, notes)`: what the site sends its own page about delivery, where the page itself doesn't show it.
// `delivery(page, result, query, notes)`: what else it takes to know the time, once the products are read.
const PLATFORMS = [
  { name: 'Blinkit',          color: '#f8cb46', home: 'https://blinkit.com/',                  search: q => `https://blinkit.com/s/?q=${q}` },
  { name: 'Zepto',            color: '#5a1e96', home: 'https://www.zepto.com/',                search: q => `https://www.zepto.com/search?query=${q}` },
  { name: 'Instamart',        color: '#fc8019', home: 'https://www.swiggy.com/instamart',      search: q => `https://www.swiggy.com/instamart/search?custom_back=true&query=${q}`,
    // Instamart blocks automated browsers, so it opens in your own Chrome and the extension sends its products back.
    viaExtension: true },
  { name: 'Flipkart Minutes', color: '#2874f0', home: 'https://www.flipkart.com/flipkart-minutes-store?marketplace=HYPERLOCAL', search: q => `https://www.flipkart.com/search?q=${q}&marketplace=HYPERLOCAL`,
    // Flipkart asks for a delivery address on the first visit in a tab (no question once products show without one):
    // pick the saved address, then search with the page's own search box.
    prepare: async (page, url, query) => {
      const prompt = page.getByText('Select delivery address').first();
      let asked = false;
      for (let t = Date.now(), shown = 0; Date.now() - t < 10000 && !asked && shown < 3;) {
        await page.waitForTimeout(400);
        asked = await prompt.isVisible().catch(() => false);
        if ((await readProducts(page, query).catch(() => [])).length) shown++;
      }
      if (!asked) return;
      await page.getByText(ADDRESS).first().click();
      await page.waitForTimeout(3000);
      const box = page.locator('input[name="q"], input[placeholder*="Search for" i]').first();
      await box.fill(query);
      await box.press('Enter');
      await page.waitForLoadState('domcontentloaded');
    } },
  { name: 'Amazon Now',       color: '#ff9900', home: 'https://www.amazon.in/tez/browse?qcbrand=qqfsWw9RkO',
    // Amazon Now's own store (only 10-minute delivery items), not general Amazon search. It expects the query encoded twice.
    search: q => `https://www.amazon.in/tez/browse/search?qcbrand=qqfsWw9RkO&searchKeyword=${encodeURIComponent(q)}`,
    // how long its stores need now, or when they open
    hears: async (r, notes) => {
      if (!r.url().includes('getPreOrderETA')) return;
      const all = (await r.json()).data.batchPreOrderETAResponse.map(s => {
        const secs = s.relativeMaxEtaInSeconds ?? s.relativeMinEtaInSeconds, opens = s.constraints?.map(c => c.extraData?.openingTime).find(Boolean);
        return secs ? deliveryAt(`${Math.ceil(secs / 60)} min`) : opens ? deliveryAt(new Date(+opens), 'opens ') : null;
      }).filter(Boolean);
      if (all.length) notes.eta = all.reduce((a, b) => (b.mins < a.mins ? b : a));
    },
    // that answer can come just after the products
    delivery: async (page, result, query, notes) => { for (let i = 0; i < 15 && !notes.eta; i++) await page.waitForTimeout(200); } },
  // journey=quick: its quick-commerce section. Without it JioMart searches whichever section was used last.
  { name: 'JioMart',          color: '#0078ad', home: 'https://www.jiomart.com/',              search: q => `https://www.jiomart.com/products?q=${q}&journey=quick`,
    hears: async (r, notes) => {
      if (/vertex.*\/products\b/.test(r.url())) for (const x of (await r.json()).items || []) (notes.slugs ||= new Map()).set(oneSpace(x.name), x.slug);
    },
    // Below what Quick has, the page lists "Shop All", its slow catalogue ("Delivery in 2 days or more"). That counts only when
    // Quick has nothing. A product's own page has the date: looks that up for the product picked for this item.
    delivery: async (page, result, query, notes) => {
      const quick = result.products.filter(x => !/days or more/i.test(x.eta));
      if (quick.length) { result.products = quick; return; }
      const x = result.products[rankItem(query, [result]).apps[0].pick], slug = x && notes.slugs?.get(oneSpace(x.name));
      if (!slug) return;
      const price = page.waitForResponse(r => r.url().includes('/products/sizes/price'), { timeout: 12000 });
      price.catch(() => {}); // reported by the await below, unless the page fails to open first
      await page.goto(`https://www.jiomart.com/product/${slug}`, { waitUntil: 'domcontentloaded', timeout: 20000 });
      const by = (await (await price).text()).match(/"delivery_promise":\{"min":"[^"]*","max":"([^"]+)"/)?.[1];
      if (by) x.eta = new Date(by);
    } },
  { name: 'BigBasket',        color: '#84c225', home: 'https://www.bigbasket.com/',            search: q => `https://www.bigbasket.com/ps/?q=${q}`,
    // its products say "10 MINS" while its quick store is open; when it is closed only this says so
    hears: async (r, notes) => {
      if (r.url().includes('/ui-svc/v2/header') && /"eta_message"\s*:\s*"closed/i.test(await r.text())) notes.eta = deliveryAt('closed');
    } },
];

// Start Chrome as a normal window (own profile: Chrome blocks automating your everyday one), then attach.
// Letting Playwright launch it adds automation flags that Instamart/BigBasket/Flipkart detect and block.
const CHROME = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
  .map(d => join(d || '', 'Google', 'Chrome', 'Application', 'chrome.exe')).find(f => existsSync(f)) || 'chrome.exe';
const DEBUG_PORT = 9333;
// The profile is opened through a short link to it: its real path is so long that Windows can't create some sites'
// storage files in it (BigBasket's basket then never loads).
const SHORT_PROFILE = join(homedir(), '.qc-chrome');
function linkProfile() {
  mkdirSync(PROFILE_DIR, { recursive: true });
  try { if (realpathSync(SHORT_PROFILE) === realpathSync(PROFILE_DIR)) return; } catch {}
  try { rmdirSync(SHORT_PROFILE); } catch {} // a link to an old place: removes the link only
  symlinkSync(PROFILE_DIR, SHORT_PROFILE, 'junction');
}
// The tool's Chrome, as Chrome itself describes it: json/list, its tabs; json/version, the address that controls it.
const devtools = path => `http://127.0.0.1:${DEBUG_PORT}/json/${path}`;
// Closes the tool's own Chrome, unless one of its tabs is on a checkout or payment page: you may be paying there.
async function closeTool() {
  const tabs = await fetch(devtools('list')).then(r => r.json(), () => null); // null: it is not open
  if (!tabs || tabs.some(t => t.type === 'page' && /checkout|payment/i.test(t.url))) return;
  const { webSocketDebuggerUrl } = await fetch(devtools('version')).then(r => r.json());
  await new Promise(done => {
    const ws = new WebSocket(webSocketDebuggerUrl), end = () => { clearTimeout(timer); ws.close(); done(); }, timer = setTimeout(end, 5000);
    ws.onopen = () => ws.send('{"id":1,"method":"Browser.close"}'); // as if you closed its window
    ws.onmessage = ws.onclose = ws.onerror = end;
  });
}
// One page that has frozen keeps the tool from attaching to Chrome at all: closes the tabs that don't answer.
async function closeFrozen() {
  const at = devtools;
  const tabs = (await (await fetch(at('list'))).json()).filter(t => t.type === 'page');
  const answers = t => new Promise(done => {
    const ws = new WebSocket(t.webSocketDebuggerUrl), end = yes => { clearTimeout(timer); ws.close(); done(yes); };
    const timer = setTimeout(() => end(false), 5000);
    ws.onopen = () => ws.send('{"id":1,"method":"Runtime.evaluate","params":{"expression":"1"}}');
    ws.onmessage = () => end(true);
    ws.onerror = () => end(true); // not a sign of a frozen page
  });
  const ok = await Promise.all(tabs.map(answers));
  if (!ok.includes(true)) await fetch(at('new?about:blank'), { method: 'PUT' }); // Chrome quits with its last tab
  for (const t of tabs.filter((_, i) => !ok[i])) {
    console.log('Closing a page that stopped responding: ' + new URL(t.url).hostname);
    await fetch(at('close/' + t.id));
  }
}
// Attaches to the tool's Chrome if it is already open, and starts it only if it isn't.
async function launch() {
  const attach = () => chromium.connectOverCDP(`http://127.0.0.1:${DEBUG_PORT}`, { timeout: 20000 });
  const isOpen = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`).then(() => true, () => false);
  let browser = isOpen ? await attach().catch(() => closeFrozen().then(attach)).catch(() => null) : null;
  if (!browser) {
    linkProfile();
    spawn(CHROME, [`--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${SHORT_PROFILE}`,
      '--no-first-run', '--no-default-browser-check', '--window-size=1280,900',
      // Leaves a strip of your own Chrome in view: Chrome stops drawing a window that is fully covered, and
      // Instamart (which runs there) then never shows its products.
      '--window-position=90,0',
      // All 7 searches run in background tabs at once; stop Chrome from pausing those tabs.
      '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
      'about:blank'],
      { detached: true, stdio: 'ignore' }).unref();
    for (let i = 0; i < 80 && !browser; i++) browser = await attach().catch(() => new Promise(r => setTimeout(r, 250)));
  }
  if (!browser) throw new Error('Could not start Chrome');
  await unminimise(browser).catch(() => {});
  return { browser, context: browser.contexts()[0] };
}
// A minimised window draws nothing, so the apps would show no products. Brings the tool's Chrome back behind your other
// windows, without taking the focus (behind.ps1); only if that fails, the way Chrome itself does it, which brings it forward.
async function unminimise(browser) {
  const cdp = await browser.newBrowserCDPSession();
  try {
    const minimised = async () => {
      const { targetInfos } = await cdp.send('Target.getTargets');
      const windows = await Promise.all(targetInfos.filter(t => t.type === 'page').map(t => cdp.send('Browser.getWindowForTarget', { targetId: t.targetId }).catch(() => null)));
      return [...new Set(windows.filter(w => w?.bounds.windowState === 'minimized').map(w => w.windowId))];
    };
    if (!(await minimised()).length) return;
    await new Promise(done => spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(import.meta.dirname, 'behind.ps1'), String(DEBUG_PORT)],
      { stdio: 'ignore', windowsHide: true }).on('exit', done).on('error', done));
    await new Promise(r => setTimeout(r, 500)); // for Chrome to notice it is back
    for (const windowId of await minimised()) await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
  } finally { await cdp.detach().catch(() => {}); }
}
// Open a page or file in your everyday Chrome (not the tool's own profile, not the Windows default browser).
// Opens in your normal Chrome, always in the "Default" profile (where the Instamart extension is),
// as a new tab in that profile's open window.
const openInChrome = target => spawn(CHROME, ['--profile-directory=Default', target], { detached: true, stdio: 'ignore' }).unref();
// Is this a page of an app you are signed in to in the tool's Chrome? Instamart's sign-in is in your everyday Chrome.
const signedInHere = url => { try { return PLATFORMS.some(p => !p.viaExtension && new URL(p.home).origin === new URL(url).origin); } catch { return false; } };
// Opens such a page as a new tab in the tool's Chrome, and brings that window forward.
async function openSignedIn(url) {
  const { browser } = await launch(); // starts it if you closed it
  await browser.close(); // detach only
  spawn(CHROME, [`--user-data-dir=${SHORT_PROFILE}`, url], { detached: true, stdio: 'ignore' }).unref();
}

// The product reader is shared with the Chrome extension (which reads Instamart in your own Chrome).
const EXTRACTOR = readFileSync(join(import.meta.dirname, 'chrome-extension', 'extractor.js'), 'utf8');
const readProducts = (page, query) =>
  page.evaluate(`${EXTRACTOR}\nextractProducts(${JSON.stringify({ max: MAX_PER_PLATFORM, query })})`);

// An app's tab: the one it already has in the tool's Chrome, or a new one.
const tabFor = async (context, p) => {
  const open = context.pages().find(t => t.url().startsWith(new URL(p.home).origin));
  return open ? awake(open) : newTab(context);
};

async function searchPlatform(page, p, query) {
  const url = p.search(encodeURIComponent(query));
  const result = { ...p, url, products: [], error: null, screenshot: null };
  const notes = {}, hear = r => { p.hears(r, notes).catch(() => {}); };
  if (p.hears) page.on('response', hear);
  try {
    const open = async () => {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      if (p.prepare) await p.prepare(page, url, query);
    };
    // If the page doesn't respond: wait 10 seconds, then refresh.
    const waitAndRefresh = async () => {
      console.log(`  ${p.name.padEnd(17)} … not responding, refreshing in 10s`);
      await page.waitForTimeout(10000);
      await open();
    };
    await open().catch(waitAndRefresh);
    // Keep checking: some sites show loading placeholders for a while before products appear.
    for (let t = Date.now(), first = 0, retried = false, before = '', same = 0; Date.now() - t < 45000;) {
      if (!first && !retried && Date.now() - t > 15000) { retried = true; await waitAndRefresh().catch(() => {}); } // still nothing
      await page.mouse.wheel(0, 900).catch(() => {}); // trigger lazy-loaded cards and images
      await page.waitForTimeout(400);
      await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
      await page.waitForTimeout(400);
      const found = await readProducts(page, query).catch(() => []);
      if (found.length) first ||= Date.now();
      if (found.length >= result.products.length) result.products = found; // the fullest list seen
      // done when the products stop changing, so a half-loaded page isn't taken: a full list needs two equal looks, a
      // short one five. Some pages never sit still: 5 seconds after the first products is enough.
      same = found.length && JSON.stringify(found) === before ? same + 1 : 0;
      before = JSON.stringify(found);
      if (first && (same >= (found.length >= MAX_PER_PLATFORM ? 1 : 4) || Date.now() - first > 5000)) break;
    }
    // Nothing for a long search (Amazon Now needs every word to match, so one typo empties it):
    // try once more with just the first and last words, "odonil purple room freshner gel" -> "odonil gel".
    const nameWords = query.split(/\s+/).filter(w => /[a-z]{3,}/i.test(w) && !/^\d/.test(w) && !/^(gms?|kgs?|ml|ltrs?|litres?|pcs|pack)$/i.test(w));
    if (!result.products.length && nameWords.length >= 3) {
      const short = `${nameWords[0]} ${nameWords[nameWords.length - 1]}`;
      const shortUrl = p.search(encodeURIComponent(short));
      console.log(`  ${p.name.padEnd(17)} … nothing found, trying "${short}"`);
      await page.goto(shortUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      if (p.prepare) await p.prepare(page, shortUrl, short);
      for (let i = 0; i < 6 && !result.products.length; i++) {
        await page.waitForTimeout(2000);
        result.products = await readProducts(page, query);
      }
      if (result.products.length) result.url = shortUrl;
    }
    if (!result.products.length) {
      result.error = 'No products found (no results, location not set, or the site blocked the request).';
      // a picture that fails must not hide why there are no products
      result.screenshot = await page.screenshot({ type: 'jpeg', quality: 50, timeout: 10000 }).then(b => b.toString('base64'), () => null);
    }
    if (result.products.length) await p.delivery?.(page, result, query, notes).catch(() => {}); // the prices count without it too
    for (const x of result.products) x.eta = deliveryAt(x.eta) || notes.eta || null;
  } catch (e) {
    result.error = e.message.split('\n')[0];
  } finally { page.off('response', hear); }
  console.log(`  ${p.name.padEnd(17)} ${result.error ? '✗ ' + result.error : '✓ ' + result.products.length + ' items'} · ${query}`);
  return result;
}

// "amul milk 1 l x3" = three of them. Up to 20, and only with a space before the x ("lunch box 2" is a product).
function parseItem(text) {
  const m = text.match(/^(.*\S)\s+[x×]\s*(\d{1,2})$/i), n = m ? +m[2] : 0;
  return n >= 1 && n <= 20 ? { query: m[1], count: n } : { query: text, count: 1 };
}
const times = it => (it.count > 1 ? ` × ${it.count}` : '');

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const rs = n => '₹' + n.toLocaleString('en-IN');
const etaHtml = eta => (eta ? `<span class="eta${eta.late ? ' late' : ''}">🚚 ${esc(eta.text)}</span>` : '<span class="eta none">🚚 not shown</span>');

// `ranked`: the same product as rankItem sees it, for its price per kg or litre (the one the product picker shows).
function card(prod, platform, ranked) {
  const oos = prod.status !== 'available';
  return `<a class="card${oos ? ' oos' : ''}" href="${esc(prod.link || platform.url)}" target="_blank">
    <img src="${esc(prod.image)}" loading="lazy" referrerpolicy="no-referrer">
    <div class="name">${esc(prod.name)}</div>
    <div class="qty">${esc(prod.qty)}</div>
    <div class="price">${rs(prod.price)} ${prod.mrp ? `<s>${rs(prod.mrp)}</s>` : ''}</div>
    ${ranked?.unit != null ? `<div class="unit">${rs(Math.round(ranked.unit))} per ${esc(ranked.unitLabel)}</div>` : ''}
    <div class="status">${oos ? 'Out of stock' : 'In stock'}</div>
    ${etaHtml(prod.eta)}
  </a>`;
}

// Ranks one item's results: each app's best pick (best) and why a pick is only a closest match (note).
function rankItem(query, results) {
  // Top strip: per platform, among in-stock products, the ones matching the most searched words
  // (accessories like cables skipped unless searched for). If the search names a size ("2 litre"),
  // that size is preferred; otherwise sizes are compared by the price for the size you asked for.
  // "65 W" -> "65w", "500 ml" -> "500ml" (units only, so "a2 buffalo" stays two words)
  const norm = s => s.toLowerCase().replace(/(\d)\s+(?=(w|g|gm|gms|kg|ml|l|ltr|mah|v|a|pcs)\b)/g, '$1');
  const UNIT_WORD = /^(\d+(\.\d+)?)?(g|gm|gms|grams?|kgs?|ml|l|ltrs?|litres?|liters?|pcs|pack)$/; // sizes are not name words
  // Packs are a preference, not part of the name: "pouch" picks the pouch where there is one.
  const PACKS = /^(pouch|bottle|jar|packet|box|carton|refill|tub)$/;
  // What a product is called, with its size line ("1 L - Tetra Pak"), and with split names joined ("Milky Mist" -> "milkymist").
  const named = x => { const t = norm(`${x.name} ${x.qty || ''}`); return `${t} ${t.replace(/\b([a-z]{3,})(?= ([a-z]{3,})\b)/g, '$1$2 ')}`; };
  const typed = norm(query).split(/[^a-z0-9.]+/).map(w => w.replace(/^\.+|\.+$/g, ''))
    .filter(w => (w.length >= 3 || /^[a-z]\d$/.test(w)) && !/^[\d.]+$/.test(w) && !UNIT_WORD.test(w) && (w !== 'dozen' || /baker/i.test(query)));
  const packs = typed.filter(w => PACKS.test(w));
  // A number of pieces: "eggs 12 pack", "12 pcs", "pack of 6". Only used when the search asks for one.
  const countOf = text => {
    const t = (text || '').toLowerCase();
    const all = [...t.matchAll(/\b(\d+)\s*(?:pcs?|pieces?|units?|nos?|n|eggs?|packs?)\b/g), ...t.matchAll(/\bpack of (\d+)\b/g)].map(m => +m[1]);
    const dozen = t.replace(/baker'?s dozen/, '').match(/(?:\b(\d+)\s*)?\bdozen\b/);
    if (dozen) all.push(12 * (dozen[1] || 1));
    return all.length && Math.max(...all) > 1 ? { kind: 'count', amount: Math.max(...all) } : null;
  };
  // Size in ml or g, e.g. "2 litre" -> {kind:'vol', amount:2000}; "2 x 500 ml" -> 1000.
  const sizeOf = text => {
    const m = (text || '').toLowerCase()
      .match(/(?:(\d+)\s*x\s*)?(\d+(?:\.\d+)?)\s*(ml|ltrs?|litres?|liters?|l|kgs?|gms?|grams?|g)\b(?:\s*x\s*(\d+)\b)?/);
    if (!m) return null;
    const [kind, per] = m[3] === 'ml' ? ['vol', 1] : /^l/.test(m[3]) ? ['vol', 1000] : /^kg/.test(m[3]) ? ['mass', 1000] : ['mass', 1];
    return { kind, amount: parseFloat(m[2]) * per * (+(m[1] || m[4] || 1)) };
  };
  const showSize = s => s.kind === 'count' ? `${s.amount} pcs` : s.kind === 'vol'
    ? (s.amount >= 1000 ? `${+(s.amount / 1000).toFixed(2)} l` : `${+s.amount.toFixed(0)} ml`)
    : (s.amount >= 1000 ? `${+(s.amount / 1000).toFixed(2)} kg` : `${+s.amount.toFixed(0)} g`);
  const wanted = sizeOf(query) || countOf(query);
  const prodSize = x => (wanted?.kind === 'count' && (countOf(x.qty) || countOf(x.name))) || sizeOf(x.qty) || sizeOf(x.name);
  const comparable = x => wanted && prodSize(x)?.kind === wanted.kind;
  const sameSize = x => comparable(x) && Math.abs(prodSize(x).amount - wanted.amount) <= wanted.amount * 0.03;
  // What the size you asked for would cost at this product's rate (₹42 for 500 ml -> ₹168 for 2 l).
  const cost = x => comparable(x) ? x.price * wanted.amount / prodSize(x).amount : x.price;
  const SAME = { charger: /charger|adapt[eo]r/ }; // shops call a laptop charger an "adapter"
  // Whole words only ("butter" must not match "buttermilk"); singular and plural both count
  // ("chargers", "egg"/"eggs", "blueberry"/"blueberries").
  const wordRe = w => {
    const e = w.replace(/\./g, '\\.');
    if (/(y|ies)$/.test(w) && w.length > 4) return new RegExp(`\\b${e.replace(/(y|ies)$/, '')}(y|ies)\\b`);
    return new RegExp(`\\b${/[^s]s$/.test(w) && w.length > 3 ? e.slice(0, -1) : e}(s|es)?\\b`);
  };
  const matches = (name, w) => (SAME[w] || wordRe(w)).test(name);
  // A typo: a word no app has, one letter away from one they do have ("freshner" -> "freshener", "dawat" -> "daawat").
  const names = results.flatMap(r => r.products.map(named));
  const oneOff = (a, b) => {
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0; while (i < a.length && a[i] === b[i]) i++;
    let j = 0; while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
    return Math.max(a.length, b.length) - i - j <= 1;
  };
  const fixTypo = w => {
    if (w.length < 5 || /\d/.test(w) || names.some(n => matches(n, w))) return w;
    const count = {};
    for (const n of names) for (const t of new Set(n.split(/[^a-z0-9]+/))) if (t[0] === w[0] && oneOff(w, t)) count[t] = (count[t] || 0) + 1;
    return Object.keys(count).sort((a, b) => count[b] - count[a])[0] || w;
  };
  const words = typed.filter(w => !PACKS.test(w)).map(fixTypo);
  // The last searched word is usually the product itself ("amul salted BUTTER"), so it weighs a bit more:
  // a salted butter of another brand beats an Amul salted buttermilk.
  const ALTERED = ['raw', 'diced', 'sliced', 'cut', 'chopped', 'peeled', 'frozen'];
  const score = x => words.reduce((s, w, i) => s + (matches(named(x), w) ? (i === words.length - 1 ? 1.5 : 1) : 0), 0);
  // Between products that match equally well, size included: the pack you asked for, and the plain thing over a raw, cut or
  // frozen one.
  const prefer = list => {
    const rank = x => packs.filter(w => matches(named(x), w)).length - (ALTERED.some(a => !words.includes(a) && matches(norm(x.name), a)) ? 1 : 0);
    const top = Math.max(...list.map(rank));
    return list.filter(x => rank(x) === top);
  };
  // Products that only go *with* the thing searched for ("charger cable", "car charger").
  const ACCESSORY = ['cable', 'connector', 'jack', 'converter', 'car', 'holder', 'cover', 'case', 'stand', 'protector'];
  // Judge by the core name: "Adapter (No Power Cable)" or "Charger | Durable Cable" is still a charger.
  const core = x => norm(x.name).split('|')[0].replace(/\b(with|without|no)\b.*$/, '');
  const accessory = x => ACCESSORY.some(a => !words.includes(a) && new RegExp(`\\b${a}\\b`).test(core(x)));
  // What a product *is*: the last word of its name, skipping sizes, brackets, "- Premium", "for laptop" and
  // words that only describe it. "Epigamia Blueberry Flavoured Yogurt" is a yogurt; "Fresh Blueberry 125 g" is a blueberry.
  const DESCRIBES = new Set(['fresh', 'frozen', 'natural', 'premium', 'imported', 'organic', 'whole', 'raw', 'loose', 'pack',
    'packet', 'pouch', 'box', 'punnet', 'tray', 'jar', 'bottle', 'tub', 'refill', 'approx', 'net', 'value', 'family', 'large',
    'small', 'medium', 'big', 'jumbo', 'mini', 'regular', 'classic', 'original', 'new', 'pcs', 'piece', 'pieces', 'nos', 'unit',
    'units', 'of', 'x', 'and', 'in', 'ripe', 'semi', 'free', 'iodised', 'iodized', 'evaporated', 'vacuum']);
  const kindOf = x => {
    const s = norm(x.name).split('|')[0].replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/\s[-–]\s.*$/, '')
      .replace(/\b(with|without|no|for)\b.*$/, '');
    const t = s.split(/[^a-z0-9.']+/).filter(w => w && !/^\d/.test(w) && !UNIT_WORD.test(w));
    while (t.length > 1 && DESCRIBES.has(t[t.length - 1])) t.pop();
    return t.slice(-2); // the last two words: a scent or variant may follow ("Detergent Powder Lemon")
  };
  const head = words[words.length - 1];
  // Things made from it, or only shaped like it ("Tomato Ketchup", "Onion Flakes", "Plastic Egg Baskets"), and things a
  // flavour goes *into*: "Amul Greek Yoghurt Blueberry" is a yoghurt even though it ends in "blueberry".
  const CARRIERS = ['yogurt', 'yoghurt', 'yougurt', 'curd', 'lassi', 'shake', 'milkshake', 'smoothie', 'ice cream', 'cake',
    'cheesecake', 'muffin', 'cookie', 'biscuit', 'bar', 'chocolate', 'truffle', 'candy', 'juice', 'drink', 'jam', 'syrup',
    'cereal', 'muesli', 'granola', 'pancake', 'wafer', 'spread', 'flavour', 'flavoured', 'flavor', 'flavored', 'essence',
    'ketchup', 'sauce', 'puree', 'chutney', 'pickle', 'soup', 'chips', 'flakes', 'makhana', 'popcorn', 'noodles', 'pasta',
    'namkeen', 'bhujia', 'seasoning', 'nankhatai', 'khari', 'toast', 'rusk', 'dried', 'dehydrated', 'seeds', 'shampoo', 'soap',
    'toy', 'playset', 'wooden', 'basket', 'storage', 'boiler'];
  const made = words.some(w => CARRIERS.includes(w)); // "onion flakes" may well be dried
  const carrierIn = x => CARRIERS.find(c => !words.includes(c) && !(made && /^(dried|dehydrated)$/.test(c)) && wordRe(c).test(norm(x.name).split('|')[0]));
  // A name with every word of a longer search is the thing itself, whatever it ends in:
  // "surf excel easy wash" is "Surf Excel Easy Wash Detergent Powder".
  // So is a shorter one when the search is a brand: most products that have the word end in something else
  // ("bisleri" is water and soda, "saffola gold" is oil).
  const ends = x => words.some(w => kindOf(x).some(k => matches(k, w)));
  const withAll = results.flatMap(r => r.products).filter(x => words.length && words.every(w => matches(named(x), w)) && !carrierIn(x));
  const brand = withAll.filter(x => !ends(x)).length > withAll.length / 2;
  const fullName = x => (words.length >= 3 || brand) && words.every(w => matches(named(x), w));
  const rightKind = x => !head || ((fullName(x) || ends(x)) && !carrierIn(x));
  // Only when some app sells the thing itself: then yogurts, bars and cheesecakes don't count as "blueberry".
  // (For "coca cola", where every product is a "soft drink", nothing is marked.)
  const checkKind = !!head && results.some(r => r.products.some(rightKind));
  const cheapest = list => list.reduce((a, b) => (b.price < a.price ? b : a), list[0]);
  // Price per kg or per litre, so a 1 kg pack beats a 200 g one that costs less but is dearer per gram.
  // Compared in the unit most of this item's products use (kg for butter, litres for milk).
  const perUnit = x => { const s = prodSize(x); return s && s.amount > 0 ? { kind: s.kind, per: x.price * (s.kind === 'count' ? 1 : 1000) / s.amount } : null; };
  const kindCount = {};
  for (const r of results) for (const x of r.products) { const u = perUnit(x); if (u) kindCount[u.kind] = (kindCount[u.kind] || 0) + 1; }
  const unitKind = Object.keys(kindCount).sort((a, b) => kindCount[b] - kindCount[a])[0];
  const unitPrice = x => { const u = perUnit(x); return u && u.kind === unitKind ? Math.round(u.per * 100) / 100 : null; };
  // The words that tell versions of a product apart: "Tata Crystal Salt" -> crystal.
  const version = x => new Set(norm(x.name).split('|')[0].replace(/z/g, 's').split(/[^a-z]+/)
    .filter(t => t.length > 2 && t !== 'pure' && !DESCRIBES.has(t) && !PACKS.test(t) && !UNIT_WORD.test(t) && !words.some(w => matches(t, w))));
  // 0 to 1, from the names and the price: every app sells the same salt at about ₹32, whatever they call it.
  const alike = (x, y) => {
    const a = version(x), b = version(y), both = [...a].filter(t => b.has(t)).length, all = a.size + b.size - both;
    return (all ? both / all : 1) * 0.55 + Math.max(0, 1 - Math.abs(Math.log(x.price / y.price)) / 0.25) * 0.45;
  };
  const plain = x => 0.4 / (1 + version(x).size); // "Tata Salt" over "Tata Salt Superlite": the ordinary one has the fewest extra words
  // Equally good products in the size asked for, per app; and the version most apps have something close to. Picking that
  // one everywhere compares like with like, not crystal salt on one app with iodised salt on the next.
  const bestOf = products => {
    const inStock = products.filter(x => x.status === 'available' && sameSize(x) && words.every(w => matches(named(x), w)) && (!checkKind || rightKind(x)));
    const main = inStock.filter(x => !accessory(x));
    return main.length ? prefer(main) : [];
  };
  const perApp = wanted && words.length > 1 ? results.map(r => bestOf(r.products)).filter(l => l.length) : [];
  let common = null;
  if (perApp.length > 1) {
    const all = perApp.flat().map(x => ({ x, support: perApp.reduce((sum, l) => sum + Math.max(...l.map(y => alike(x, y) + plain(y))), 0) }));
    common = all.reduce((a, b) => (b.support - a.support || a.x.price - b.x.price) > 0.001 ? b : a).x;
  }
  const pick = products => {
    const inStock = products.filter(x => x.status === 'available');
    const sameKind = checkKind ? inStock.filter(rightKind) : [];
    const main = (sameKind.length ? sameKind : inStock).filter(x => !accessory(x));
    const pool = main.length ? main : sameKind.length ? sameKind : inStock;
    const top = Math.max(0, ...pool.map(score));
    const cands = pool.filter(x => score(x) === top);
    if (wanted) {
      const exact = cands.filter(sameSize);
      if (exact.length) {
        const same = prefer(exact);
        if (!common || !words.every(w => matches(named(same[0]), w))) return cheapest(same);
        const near = Math.max(...same.map(x => alike(common, x)));
        return cheapest(same.filter(x => alike(common, x) >= near - 0.1));
      }
      const comp = cands.filter(comparable);
      // not sold in that size: the nearest size (a 7 kg bag is no stand-in for 1 kg), then the cheaper rate
      const gap = x => Math.abs(Math.log(prodSize(x).amount / wanted.amount));
      if (comp.length) return comp.reduce((a, b) => (gap(b) - gap(a) || cost(b) - cost(a)) < 0 ? b : a);
    }
    // No size asked for: the lowest price per kg / litre among the products whose size is known.
    const sized = prefer(cands).filter(x => unitPrice(x) !== null);
    if (sized.length) return sized.reduce((a, b) => (unitPrice(b) < unitPrice(a) ? b : a));
    return cheapest(prefer(cands)) || products[0];
  };
  // Missing searched words or a different size -> only a "closest match"; note says why, in words.
  const assess = p => {
    const missing = words.filter(w => !matches(named(p), w));
    const otherKind = checkKind && !missing.includes(head) && !rightKind(p);
    const offSize = !!wanted && !sameSize(p);
    const note = [
      otherKind ? `a ${(carrierIn(p) || kindOf(p).at(-1) || 'different product').replace(/^flavou?red$|^flavou?r$/, 'flavoured product')}, not plain ${head}` : '',
      missing.length ? `no “${missing.join(' ')}”` : '',
      !offSize ? '' : comparable(p)
        ? `${showSize(prodSize(p))}, not ${showSize(wanted)} · ≈${rs(Math.round(cost(p)))} for ${showSize(wanted)}`
        : `size not listed (you asked for ${showSize(wanted)})`,
    ].filter(Boolean).join(' · ');
    const wrongName = missing.length > 0 || otherKind;
    return { wrongName, offSize, partial: wrongName || offSize, note, cost: Math.round(cost(p) * 100) / 100 };
  };
  // Everything the results page needs to rank, and re-rank when you pick a different product.
  return {
    query,
    apps: results.map(r => {
      const p = pick(r.products);
      return {
        name: r.name, color: r.color,
        products: r.products.map(x => ({ name: x.name, qty: x.qty, price: x.price, mrp: x.mrp, status: x.status, eta: x.eta || null,
          link: x.link || r.url, image: x.image, ...assess(x),
          unit: unitPrice(x), unitLabel: { vol: 'litre', count: 'piece' }[unitKind] || 'kg' })),
        pick: p ? r.products.indexOf(p) : -1,
      };
    }),
  };
}

// The bar at the top of every page: is the tool ready for you, and if not, how far is it? `busy` = wait, `ready` = your turn,
// `check` = finished, but read the notes first, `stopped` = start the tool again. setBar runs in the pages.
const BAR_CSS = `
  #bar{position:sticky;top:0;z-index:20;background:#fff;box-shadow:0 2px 8px #0002;padding:10px 24px 12px;font-size:15px}
  #bar div{display:flex;align-items:center;gap:10px} #bar span{flex:1} #bar b{color:#fff;border-radius:12px;padding:2px 12px;white-space:nowrap} #bar em{font-style:normal;color:#666}
  #bar i{display:block;height:8px;border-radius:4px;background:#e8e8ec;margin-top:8px;overflow:hidden} #bar u{display:block;height:100%;border-radius:4px;transition:width .5s}
  #bar b,#bar u{background:#d98e04} #bar.is-ready b,#bar.is-ready u{background:#1a7f37} #bar.is-check b,#bar.is-check u{background:#a8741a} #bar.is-stopped b,#bar.is-stopped u{background:#b3261e}
`;
const BAR_LABELS = { busy: '⏳ Not ready yet', ready: '✅ Ready', check: '⚠ Check first', stopped: '⛔ Stopped' };
const barHtml = (kind, pct, text) => `<div id="bar" class="is-${kind}" role="status"><div><b>${BAR_LABELS[kind]}</b><span>${esc(text)}</span><em>${Math.round(pct)}%</em></div><i><u style="width:${pct}%"></u></i></div>`;
const BAR_JS = `function setBar(kind, pct, text) {
  const bar = document.getElementById('bar');
  bar.className = 'is-' + kind;
  bar.querySelector('b').textContent = ${JSON.stringify(BAR_LABELS)}[kind];
  bar.querySelector('span').textContent = text;
  bar.querySelector('em').textContent = Math.round(pct) + '%';
  bar.querySelector('u').style.width = pct + '%';
}`;
// Tells the tool when its page opens (and every 30 seconds after), and when it closes, reloads or moves on: once none is
// open, the tool closes too (see watchPages). Each copy of the page has its own name, so a reload or a second tab is told apart.
const TRACK_JS = token => `<script>{const page = Math.random().toString(36).slice(2), tell = what => navigator.sendBeacon('/' + what, JSON.stringify({ token: '${token}', page }));
addEventListener('pageshow', () => tell('here')); addEventListener('pagehide', () => tell('gone')); setInterval(() => tell('here'), 30000);}</script>`;
// Notices that the page you searched from was closed: `closed` runs once no copy of it has been open for 10 seconds (a
// reload is back long before that). `seen(what, page)` takes each page's 'here' and 'gone'. A page that went without a
// word (Chrome unloads a tab left in the background to save memory, and loads it anew when you go back to it) no longer
// counts once it has been silent for 3 minutes; a page that is open says 'here' at least once a minute, even in the background.
function watchPages(closed) {
  const open = new Map(); // each page, and when it last said 'here'
  let timer;
  return (what, page) => {
    if (what === 'here') { open.set(page, Date.now()); clearTimeout(timer); return; }
    if (!open.delete(page)) return;
    for (const [p, t] of open) if (Date.now() - t > 3 * 60 * 1000) open.delete(p);
    if (!open.size) { clearTimeout(timer); timer = setTimeout(closed, 10000); }
  };
}

const CSS = `${BAR_CSS}  #bar{margin:-24px -24px 20px}
  body{font-family:system-ui,sans-serif;margin:0;padding:24px;background:#f5f5f7;color:#1d1d1f}
  h1{margin:0 0 4px} .sub{color:#666;margin-bottom:12px}
  h2{font-size:18px;margin:28px 0 10px;display:flex;align-items:center;gap:8px}
  .dot{width:12px;height:12px;border-radius:50%} h2 a{font-size:13px;font-weight:400;color:#06c}
  .row{display:flex;gap:12px;overflow-x:auto;padding-bottom:6px}
  .card{flex:0 0 170px;background:#fff;border-radius:12px;padding:10px;text-decoration:none;color:inherit;box-shadow:0 1px 3px #0001;position:relative}
  .card img{width:100%;height:140px;object-fit:contain} .card.oos{opacity:.5}
  .name{font-size:13px;line-height:1.3;height:3.9em;overflow:hidden;margin-top:6px}
  .qty{font-size:12px;color:#777;height:1.3em} .price{font-weight:700;margin-top:4px} .unit{font-size:12px;color:#1a7f37;font-weight:600} s{color:#999;font-weight:400;font-size:12px}
  .status{font-size:12px;margin-top:2px;color:#1a7f37} .oos .status{color:#c00}
  .eta{display:inline-block;white-space:nowrap;font-size:12px;color:#1a7f37} .eta.none{color:#888} .eta.late{background:#c5221f;color:#fff;font-weight:700;border-radius:6px;padding:2px 6px} .basket small .eta{font-size:11px}
  .plat{position:absolute;top:8px;left:8px;color:#fff;font-size:11px;padding:2px 6px;border-radius:6px}
  .top{background:linear-gradient(135deg,#fff7d6,#e9f9ee);border:2px solid #f0c330;border-radius:16px;padding:4px 16px 16px;box-shadow:0 4px 14px #f0c33033}
  .top h2{margin:10px 0 6px;color:#7a5a00} .top+.top{margin-top:10px}
  .card:has(.best){outline:3px solid #1a7f37}
  .best{position:absolute;top:8px;right:8px;background:#1a7f37;color:#fff;font-size:11px;font-weight:700;padding:2px 6px;border-radius:6px}
  .partial{font-size:11px;font-weight:600;color:#8a5300;background:#fff1d6;border-radius:6px;padding:3px 6px;margin-top:4px;line-height:1.35}
  .card:has(.partial){opacity:.8}
  .err{color:#a00;font-size:14px} .err img{display:block;max-width:420px;margin-top:8px;border:1px solid #ddd}
  .wrap{overflow-x:auto} .help{font-size:12px;color:#777;margin:8px 0 0}
  .basket{border-collapse:collapse;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px #0001;font-size:14px;min-width:100%}
  .basket th,.basket td{padding:8px 10px;border-bottom:1px solid #eee;text-align:right;white-space:nowrap}
  .basket th:first-child,.basket td:first-child{text-align:left;white-space:normal}
  .basket th .dot{display:inline-block;margin-right:4px} .basket a{color:#06c}
  .basket .na{color:#a8741a} .basket .low{background:#e3f6e8;color:#1a7f37;font-weight:700}
  .basket .total td{font-weight:700;background:#fafafa} .basket td.win{background:#1a7f37;color:#fff}
  .early td{white-space:normal;min-width:84px;vertical-align:top}
  .basket small{display:block;font-weight:400;font-size:11px;color:#888} .basket td.win small{color:#d8f5df}
  .offers .best{position:static;margin-left:4px} .offers td{white-space:normal} .offers .basket th,.offers .basket td{padding:7px 8px} .offers .basket td.tick+td{text-align:left;white-space:nowrap} .offers .basket td.tick+td small{white-space:normal} .offers .basket th:nth-child(2){text-align:left} .offers .basket td.tick~td:nth-child(4){white-space:nowrap} .offers .basket td.tick~td:nth-child(4) small{white-space:normal}
  .pickwrap{flex:0 0 190px;display:flex;flex-direction:column;gap:6px} .pickwrap .card{flex:none}
  .pickbtn{width:100%;font:inherit;font-size:12px;padding:5px 6px;border:1px solid #d6c27a;border-radius:6px;background:#fff;cursor:pointer;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis} .hidden .pickbtn{width:auto;max-width:220px}
  #pickdlg{width:min(460px,94vw);max-height:80vh;overflow:auto;padding:0;border:0;border-radius:12px;box-shadow:0 10px 40px rgba(0,0,0,.3)} #pickdlg::backdrop{background:rgba(0,0,0,.35)}
  #pickdlg .ph{position:sticky;top:0;z-index:1;background:#fff;padding:12px 44px 10px 14px;border-bottom:1px solid #eee;font-size:14px} #pickdlg .px{position:absolute;right:6px;top:4px;border:0;background:none;font-size:18px;cursor:pointer;padding:6px 10px}
  #pickdlg .po{display:flex;gap:10px;align-items:center;width:100%;padding:8px 12px;border:0;border-bottom:1px solid #f0f0f0;background:#fff;font:inherit;text-align:left;cursor:pointer;color:inherit} #pickdlg .po:hover{background:#fafaf2} #pickdlg .po.on{background:#eaf6ec;box-shadow:inset 3px 0 #1a7f37}
  #pickdlg .po img{width:56px;height:56px;object-fit:contain;flex:none;background:#fafafa;border-radius:6px} #pickdlg .pd{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
  #pickdlg .pn,#pickdlg .pt{font-size:13px} #pickdlg .pt{font-weight:600} #pickdlg .pq{font-size:12px;color:#777} #pickdlg .oosn{font-size:12px;color:#b42318} #pickdlg .pp{flex:none;font-size:14px}
  .mine{font-size:11px;font-weight:600;color:#1a7f37;background:#e3f6e8;border-radius:6px;padding:3px 6px;margin-top:4px}
  .hidden{display:flex;flex-wrap:wrap;gap:8px;align-items:center;font-size:12px;color:#777;margin-top:8px}
  .status2{font-size:15px;color:#7a5a00} .winner{font-size:18px;margin:8px 0 12px} .winner small{display:block;font-size:13px;color:#555;margin-top:4px}
  .deal{margin:8px 0;line-height:2} .chip{display:inline-block;font-size:13px;line-height:1.4;background:#fff;border:1px solid #ddd;border-radius:14px;padding:3px 10px;margin:0 0 0 6px}
  .deal .none{color:#777;font-size:13px} .deal ul,.help ul{margin:6px 0;padding-left:20px;font-size:12px;color:#555}
  .apps{margin-top:12px;background:#fff;border:1px solid #ddd;border-radius:12px;padding:12px 16px} .apps summary{cursor:pointer;font-weight:600} .apps summary span{font-weight:400;font-size:13px;color:#a8741a}
  .ready{background:#1a7f37;color:#fff;font-size:20px;font-weight:700;text-align:center;border-radius:12px;padding:12px;margin:8px 0;animation:ready .6s ease-in-out 6 alternate} .ready.check{background:#a8741a} @keyframes ready{to{opacity:.25}}
  details.help{cursor:default} details.help summary{cursor:pointer}
  .past{font-size:11px;color:#777;margin-top:2px} .past.good{color:#1a7f37;font-weight:600} .past.bad{color:#a8741a}
  .use{font:inherit;font-size:11px;margin:0 0 0 6px;padding:0;border:0;background:none;color:#06c;cursor:pointer;text-decoration:underline} .chip.used{color:#999} .chip.used s{color:#999}
  .offers .basket td.tick{text-align:center;width:60px} .offers .basket th:first-child{width:60px} .tick input{width:19px;height:19px;margin:0;vertical-align:middle;cursor:pointer}
  .allapps{margin:10px 0} .allapps button{font:inherit;font-size:14px;font-weight:600;padding:8px 14px;border:1px solid #1a7f37;border-radius:8px;background:#1a7f37;color:#fff;cursor:pointer} .allapps button:disabled{opacity:.45;cursor:default} .allapps small{color:#666}
  .split{font-size:15px;background:#fff;border:1px solid #f0c330;border-radius:12px;padding:10px 14px;margin:12px 0} .split small{display:block;color:#666;font-size:12px;margin-top:4px} .split div{margin-top:10px} .split ul{margin:4px 0;padding-left:22px;font-size:14px}
  .split button{font:inherit;font-weight:600;padding:9px 14px;margin-top:12px;border:0;border-radius:8px;background:#1a7f37;color:#fff;cursor:pointer} .split button:disabled{opacity:.45;cursor:default}
  .chip.promo{border-color:#f0c330;background:#fffbe8;font-weight:600} .chip.on{border-color:#1a7f37;background:#e3f6e8;color:#1a7f37;font-weight:700}
  .list div{display:flex;align-items:center;gap:8px;padding:5px 0;border-bottom:1px solid #0001} .list div span{flex:1;font-size:15px} .list div b{min-width:18px;text-align:center}
  .list input{flex:1;font-size:15px;padding:8px 10px;border:1px solid #d6c27a;border-radius:8px;min-width:0} .list button{font:inherit;font-size:13px;padding:5px 10px;border:1px solid #ccc;border-radius:8px;background:#fff;cursor:pointer} .list button:disabled,.list input:disabled{opacity:.45;cursor:default}
  .list button.go{background:#1a7f37;border-color:#1a7f37;color:#fff;font-weight:600} .list form{display:flex;gap:8px;margin-top:10px}
  #retry{margin-top:4px} #retry>summary{font-size:14px;padding:6px 0 2px} #retry p{margin:6px 0} #retry span{font-size:13px} #retry .dot{display:inline-block;margin-right:6px} #retry b{min-width:0} #retry small{display:block;color:#777} #retry .miss{color:#a03c00}
  .fold{padding:0 16px;margin-top:10px;scroll-margin-top:80px;box-shadow:none} .fold[open]{padding-bottom:14px} .fold>summary,#retry>summary{cursor:pointer;font-weight:700;color:#7a5a00;padding:8px 0} .fold>summary:hover,#retry>summary:hover{text-decoration:underline}
  .sum{font-weight:400;font-size:13px;color:#555;margin-left:10px} .fold .apps{box-shadow:none}
  #list{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(380px,100%),1fr));gap:0 28px;border:0;padding:0;align-items:stretch} .na2{color:#888;font-size:12px}
  .items{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(440px,100%),1fr));gap:8px 12px} .items .fold{margin:0;min-width:0} .items .fold[open]{grid-column:1/-1}
  h1:has(+.sub),h1+.sub{display:inline-block;margin-right:14px} .split .parts>div{margin-top:0} .split .parts{margin-top:6px}
  .parts{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:0 24px}
  .mix{scroll-margin-top:80px} .mix select{width:100%;min-width:220px;font-size:13px;padding:6px;border:1px solid #d6c27a;border-radius:8px;background:#fff} .mix .basket td{white-space:normal} .mix .basket{margin-bottom:12px}
  .mix button{font:inherit;font-size:13px;padding:7px 12px;margin:0 6px 10px 0;border:1px solid #ccc;border-radius:8px;background:#fff;cursor:pointer} .mix button.go{background:#1a7f37;border-color:#1a7f37;color:#fff;font-weight:600;font-size:15px} .mix button:disabled{opacity:.45;cursor:default}
  .deal details{font-size:12px;color:#777;line-height:1.5} .deal img{max-width:560px;width:100%;border-radius:8px}
`;

const page = (title, body) => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(title)} — Quick commerce, ${esc(LOCATION.split(',')[0])}</title>
<style>${CSS}</style></head><body>${body}</body></html>`;
const stamp = () => `<div class="sub">${esc(LOCATION)} · ${new Date().toLocaleString('en-IN')}</div>`;

// The results page for one item or a shopping list. The top rows and basket table are drawn in the browser
// (CLIENT below) from DATA, so picking a different product re-ranks and re-totals instantly.
// `cart` = { token, version } while the tool can check carts and change the list for this page; `live` = a finished cart check to show.
function renderPage(items, cart = null, live = null) {
  const data = items.map(it => ({ ...rankItem(it.query, it.results), count: it.count || 1 }));
  const history = loadHistory();
  for (const it of data) for (const a of it.apps) for (const x of a.products) x.past = pastPrice(history, a.name, x);
  const multi = items.length > 1;
  // a drop-down: its title carries the main result (filled in by foldTitles), so it can stay shut
  const fold = (id, title, inner, cls = '', open = false) => `<details class="top fold ${cls}" id="${id}"${open ? ' open' : ''}><summary>${title}<span class="sum" id="${id}-sum"></span></summary>${inner}</details>`;
  const topBox = i => `<div id="top${i}"></div>
<p class="help">Cheapest first. Wrong product? Pick the right one with the button under it. Your pick is remembered for the next time you search this.</p>`;
  const offersBox = `<section class="top offers"><h2>💰 What you'd actually pay</h2><div id="offers"></div></section>
${fold('mix', '🛒 Your final cart: choose any product from any app', '<div id="mixpick"></div><div id="mixpay"></div>', 'mix')}
${fold('offerbox', '🎁 Offers for this cart', '<div id="deals"></div>', 'deals')}`;
  const listBox = cart ? `<section class="top list"><h2>📝 Your list</h2><div id="list"></div>
<form id="addform"><input id="additem" placeholder="Add an item, e.g. haldi 200 gm (commas for several, x2 for two)" autocomplete="off"><button class="go">+ Add</button></form><p class="help" id="listmsg" style="margin:0"></p>${retryBox(items)}</section>` : '';
  const body = multi
    ? `<h1>Shopping list · ${items.length} items</h1>${stamp()}${listBox}${offersBox}
${fold('basketbox', '🧺 Basket: item prices on each app', '<div id="basket"></div>')}
<h2>🏷️ Each item: every app's match, and where to change a wrong one</h2><div class="items">
${items.map((it, i) => fold(`item${i}`, `${i + 1}. ${esc(it.query)}${times(it)}`, topBox(i) + appRows(it.results, data[i].apps))).join('')}</div>`
    : `<h1>“${esc(items[0].query)}”${times(items[0])}</h1>${stamp()}${listBox}${offersBox}${fold('item0', '🏷️ Top match on each app', topBox(0) + appRows(items[0].results, data[0].apps), '', true)}`;
  const json = v => JSON.stringify(v).replace(/</g, '\\u003c');
  return page(items.map(it => it.query).join(', '),
    `${cart ? barHtml('busy', 0, 'Opening the results…') + TRACK_JS(cart.token) : ''}${body}<script>const DATA = ${json(data)}, CART = ${json(cart)}, LIVE_DONE = ${json(live)}, WALLET = ${json(loadWallet())}, FEES = ${json(readJson(FEES_FILE, {}))}, OFFERS = ${json(knownOffers())};\n${PAY}\n${BAR_JS}\n${CLIENT}</script>`);
}

// What a retry of an app searches: the items it found nothing for, or everything if it found something for each.
const toRetry = (items, name) => {
  const none = items.filter(it => !it.results.find(r => r.name === name)?.products.length);
  return none.length ? none : items;
};
// One button per app to search it again by hand, e.g. when its page did not load. The apps that found nothing come first.
function retryBox(items) {
  const rows = PLATFORMS.map(p => {
    const failed = items.map(it => ({ it, r: it.results.find(r => r.name === p.name) })).filter(x => !x.r?.products.length);
    return { p, failed };
  }).sort((a, b) => b.failed.length - a.failed.length);
  const bad = rows.filter(x => x.failed.length).map(x => x.p.name);
  const button = (names, label) => `<button data-retry="${esc(names.join('|'))}">🔄 ${label}</button>`;
  return `<details id="retry"><summary>🔄 Re-search in any app${bad.length ? `<span class="sum">⚠ missing results: ${esc(bad.join(', '))}</span>` : ''}</summary>${bad.length > 1 ? `<p>${button(bad, `Retry all ${bad.length} apps with missing results`)}</p>` : ''}${rows.map(({ p, failed }) => `<div${failed.length ? ' class="miss"' : ''}><span><i class="dot" style="background:${p.color}"></i><b>${esc(p.name)}</b> ${failed.length
    ? `⚠ nothing for ${esc(failed.map(x => x.it.query).join(', '))}<small>${esc(failed[0].r?.error || '')} <a href="${esc(failed[0].r?.url || p.home)}" target="_blank">See its page ↗</a></small>`
    : items.length > 1 ? `✓ found all ${items.length} items` : '✓ found it'}</span>${button([p.name], failed.length ? 'Retry' : 'Search again')}</div>`).join('')}</details>`;
}

// Shown while searching: each app's pick and price as soon as that app answers.
function progressPage(items, all, done, token) {
  const cell = (it, p) => {
    const a = it.apps.find(x => x.name === p.name), x = a?.products[a.pick];
    if (!a) return '<td class="na">⏳</td>';
    if (!x || x.status !== 'available') return '<td class="na">—</td>';
    const ok = !x.partial, low = Math.min(...it.apps.map(b => b.products[b.pick]).filter(y => y && y.status === 'available' && !y.partial).map(y => y.price));
    return `<td class="${ok && x.price === low ? 'low' : ok ? '' : 'na'}">${rs(x.price)}${ok ? '' : ' ⚠'}<small>${esc(x.name.slice(0, 40))}${x.qty ? ' · ' + esc(x.qty) : ''}</small>${x.eta ? `<small>${etaHtml(x.eta)}</small>` : ''}</td>`;
  };
  const rows = items.map((q, i) => ({ q: q + times(all[i]), n: done[i], apps: rankItem(q, all[i].results.filter(Boolean)).apps }));
  const got = done.reduce((a, b) => a + b, 0), total = items.length * PLATFORMS.length;
  return page('Searching…', `${barHtml('busy', Math.max(3, 100 * got / total), got < total ? `Searching: ${got} of ${total} app searches done. The results open here by themselves.` : 'Putting the results together.')}<h1>Searching ${items.length > 1 ? `${items.length} items` : `“${esc(items[0])}”`} on ${PLATFORMS.length} apps…</h1>${stamp()}
<section class="top"><h2>⚡ Prices so far</h2><div class="wrap"><table class="basket early"><tr><th>Item</th>${PLATFORMS.map(p => `<th><span class="dot" style="background:${p.color}"></span>${esc(p.name)}</th>`).join('')}</tr>
${rows.map(r => `<tr><td>${esc(r.q)}<small>${r.n === PLATFORMS.length ? '✓ all apps' : `⏳ ${r.n} of ${PLATFORMS.length} apps`}</small></td>${PLATFORMS.map(p => cell(r, p)).join('')}</tr>`).join('')}</table></div>
<p class="help">Prices for one of each item, without fees, and a pick can still change as more apps answer. Green = lowest so far, ⚠ = not an exact match. Nothing is added to any cart: you choose that on the results page. A small Instamart window opens in the corner for each item and closes by itself; just don't cover it.</p></section>${TRACK_JS(token)}`)
    .replace('<head>', '<head><meta http-equiv="refresh" content="2">');
}

// Every app's own results, as found: folded into one box, so the next item is close. An app that failed is named on the box.
// `ranked`: rankItem's apps for these results, in the same order, product for product.
function appRows(results, ranked) {
  const failed = results.filter(r => r.error).map(r => r.name);
  return `<details class="apps"><summary>All results from each app (${results.reduce((n, r) => n + r.products.length, 0)} products)${failed.length ? ` <span>⚠ no results from ${esc(failed.join(', '))}</span>` : ''}</summary>${results.map((r, k) => `
<h2><span class="dot" style="background:${r.color}"></span>${esc(r.name)} <a href="${esc(r.url)}" target="_blank">open search ↗</a></h2>
${r.error
    ? `<div class="err">${esc(r.error)}${r.screenshot ? `<img src="data:image/jpeg;base64,${r.screenshot}">` : ''}</div>`
    : `<div class="row">${r.products.map((p, j) => card(p, r, ranked?.[k]?.products[j])).join('')}</div>`}`).join('')}</details>`;
}

// Runs in the results page: draws each item's top row (with a product picker per app) and the basket
// table from DATA, and redraws them when you pick a product. Picks are saved in the browser (localStorage)
// per item + app, so searching the same item again starts from your pick.
const CLIENT = String.raw`
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const rs = n => '₹' + n.toLocaleString('en-IN');
// when it would come, in red if that is more than an hour after the search
const etaHtml = eta => eta ? '<span class="eta' + (eta.late ? ' late' : '') + '">🚚 ' + esc(eta.text) + '</span>' : '<span class="eta none">🚚 not shown</span>';
const KEY = (it, app) => 'qcpick|' + it.query.trim().toLowerCase() + '|' + app.name;
for (const it of DATA) for (const app of it.apps) {
  app.auto = app.pick; app.chosen = false;
  const saved = localStorage.getItem(KEY(it, app));
  if (saved === '__none') { app.pick = -1; app.chosen = true; }
  else if (saved) { const k = app.products.findIndex(p => p.name === saved); if (k >= 0) { app.pick = k; app.chosen = true; } }
}
// An app's current pick; your own pick always counts as the exact match.
const entry = app => {
  const p = app.products?.[app.pick];
  return p && { app, p, exact: app.chosen || !p.partial, wrongName: !app.chosen && p.wrongName, offSize: !app.chosen && p.offSize };
};
const ok = e => e && e.p.status === 'available' && e.exact; // what counts toward totals
function choose(i, a, value) {
  const it = DATA[i], app = it.apps[a];
  if (value === 'auto') { localStorage.removeItem(KEY(it, app)); app.pick = app.auto; app.chosen = false; }
  else if (value === 'none') { localStorage.setItem(KEY(it, app), '__none'); app.pick = -1; app.chosen = true; }
  else { app.pick = +value; app.chosen = true; localStorage.setItem(KEY(it, app), app.products[app.pick].name); }
  if (MIX[mixId(it)] && MIX[mixId(it)].app === app.name) setMix({ ...MIX, [mixId(it)]: { app: app.name, name: '' } }); // your final cart follows it
  render();
  if (ticked(app.name)) fillCart(app.name, jobOf(app.name)); // its cart holds the old pick
  else refillSoon(); // your final cart may hold it
}
const pickLabel = app => !app.chosen ? 'Auto pick ✓' : app.pick < 0 ? '✗ Not on this app' : 'Your pick: ' + app.products[app.pick].name;
const picker = (i, a) => '<button type="button" class="pickbtn" onclick="openPick(' + i + ',' + a + ')">' + esc(pickLabel(DATA[i].apps[a])) + ' ▾</button>';
// The app's products with their photos, in a box over the page: a list inside the sideways-scrolling row of cards would be cut off.
function openPick(i, a) {
  const it = DATA[i], app = it.apps[a], auto = app.products[app.auto];
  let d = document.getElementById('pickdlg');
  if (!d) {
    d = document.body.appendChild(document.createElement('dialog'));
    d.id = 'pickdlg';
    d.addEventListener('click', e => {
      if (e.target === d || e.target.closest('.px')) return d.close(); // outside the box, or ✕
      const b = e.target.closest('[data-v]');
      if (b) { d.close(); choose(+d.dataset.i, +d.dataset.a, b.dataset.v); }
    });
  }
  d.dataset.i = i; d.dataset.a = a;
  const opt = (v, on, inner) => '<button type="button" class="po' + (on ? ' on' : '') + '" data-v="' + v + '">' + inner + '</button>';
  d.innerHTML = '<div class="ph"><b>' + esc(app.name) + '</b> · ' + esc(it.query) + '<button type="button" class="px" aria-label="Close">✕</button></div>'
    + opt('auto', !app.chosen, '<span class="pd"><span class="pt">Auto pick</span><span class="pq">The tool picks the best match' + (auto ? ': ' + esc(auto.name) : '') + '</span></span>')
    + app.products.map((p, k) => opt(k, app.chosen && app.pick === k, '<img src="' + esc(p.image || '') + '" alt="" loading="lazy" referrerpolicy="no-referrer">'
      + '<span class="pd"><span class="pn">' + esc(p.name) + '</span><span class="pq">' + esc(p.qty || '') + (p.unit != null ? ' · ' + rs(Math.round(p.unit)) + ' per ' + esc(p.unitLabel) : '') + '</span>'
      + (p.status !== 'available' ? '<span class="oosn">Out of stock</span>' : '') + '<span>' + etaHtml(p.eta) + '</span></span><b class="pp">' + rs(p.price) + '</b>')).join('')
    + opt('none', app.chosen && app.pick < 0, '<span class="pd"><span class="pt">✗ Not on this app</span><span class="pq">Leave ' + esc(app.name) + ' out for this item</span></span>');
  d.showModal();
}
// Today's price against the earlier days it was seen.
const dayName = d => new Date(d + 'T00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
function pastNote(p) {
  const h = p.past;
  if (!h) return '';
  if (p.price < h.low) return '<div class="past good">📉 Lowest yet: was ' + rs(h.low) + ' on ' + dayName(h.lowOn) + '</div>';
  if (p.price > h.low) return '<div class="past' + (p.price > h.low * 1.05 ? ' bad' : '') + '">' + r2(p.price - h.low) + ' more than on ' + dayName(h.lowOn) + ' (' + rs(h.low) + ')</div>';
  return '<div class="past">' + (h.last > p.price ? 'Back to your lowest, as on ' + dayName(h.lowOn) : 'Same as on ' + dayName(h.lastOn) + ', your lowest') + '</div>';
}
function topRow(it, i) {
  const list = it.apps.map(entry).filter(Boolean).sort((a, b) => (a.p.status !== 'available') - (b.p.status !== 'available')
    || a.wrongName - b.wrongName || a.offSize - b.offSize
    // cheapest per kg / litre first; products with no size listed come after those with one
    || (a.p.unit == null) - (b.p.unit == null) || (a.p.unit != null ? a.p.unit - b.p.unit : a.p.cost - b.p.cost));
  const cards = list.map((e, n) => {
    const a = it.apps.indexOf(e.app), oos = e.p.status !== 'available';
    return '<div class="pickwrap"><a class="card' + (oos ? ' oos' : '') + '" href="' + esc(e.p.link) + '" target="_blank">'
      + '<span class="plat" style="background:' + e.app.color + '">' + esc(e.app.name) + '</span>'
      + (n === 0 && ok(e) ? '<span class="best">Cheapest</span>' : '')
      + '<img src="' + esc(e.p.image) + '" loading="lazy" referrerpolicy="no-referrer">'
      + '<div class="name">' + esc(e.p.name) + '</div><div class="qty">' + esc(e.p.qty) + '</div>'
      + (!e.exact ? '<div class="partial">⚠ Not an exact match: ' + esc(e.p.note) + ' · pick the right one below</div>'
        : e.app.chosen ? '<div class="mine">✓ Your pick</div>' : '')
      + '<div class="price">' + rs(e.p.price) + ' ' + (e.p.mrp ? '<s>' + rs(e.p.mrp) + '</s>' : '') + '</div>'
      + (e.p.unit != null ? '<div class="unit">' + rs(Math.round(e.p.unit)) + ' per ' + e.p.unitLabel + '</div>' : '<div class="unit">size not listed</div>')
      + pastNote(e.p) + '<div class="status">' + (oos ? 'Out of stock' : 'In stock') + '</div>' + etaHtml(e.p.eta) + '</a>' + picker(i, a) + '</div>';
  }).join('');
  // Apps left out (you chose "Not on this app") can be added back here.
  const left = it.apps.map((app, a) => ({ app, a })).filter(x => x.app.pick < 0 && x.app.products.length);
  return '<div class="row">' + cards + '</div>' + (left.length ? '<div class="hidden">Not counted: '
    + left.map(x => '<span>' + esc(x.app.name) + ' ' + picker(i, x.a) + '</span>').join('') + '</div>' : '');
}
function basket() {
  const all = DATA.flatMap(it => it.apps);
  const apps = [...new Set(all.map(a => a.name))];
  const at = (it, name) => entry(it.apps.find(a => a.name === name) || {});
  const round = n => Math.round(n * 100) / 100;
  const mix = DATA.map(it => it.apps.map(entry).filter(ok).reduce((a, b) => (!a || b.p.price < a.p.price ? b : a), null));
  const totals = apps.map(name => {
    const got = DATA.map(it => at(it, name)).filter(ok);
    return { name, n: got.length, sum: round(DATA.reduce((s, it) => { const e = at(it, name); return ok(e) ? s + e.p.price * it.count : s; }, 0)) };
  });
  const winner = totals.filter(t => t.n === DATA.length).reduce((a, b) => (!a || b.sum < a.sum ? b : a), null);
  const cell = (e, i) => !e ? '<td class="na">—</td>' : e.p.status !== 'available' ? '<td class="na">out of stock</td>'
    : '<td class="' + (!e.exact ? 'na' : e === mix[i] ? 'low' : '') + '" title="' + esc(e.p.name + ' · ' + e.p.qty + (e.exact ? '' : ' · ' + e.p.note)) + '">'
      + rs(round(e.p.price * DATA[i].count)) + (e.exact ? '' : ' ⚠') + (DATA[i].count > 1 ? '<small>' + DATA[i].count + ' × ' + rs(e.p.price) + '</small>' : '') + (e.p.eta ? '<small>' + etaHtml(e.p.eta) + '</small>' : '') + '</td>';
  const color = name => all.find(a => a.name === name).color;
  return '<div class="wrap"><table class="basket"><tr><th>Item</th>'
    + apps.map(n => '<th><span class="dot" style="background:' + color(n) + '"></span>' + esc(n) + '</th>').join('') + '<th>Cheapest at</th></tr>'
    + DATA.map((it, i) => '<tr><td><a href="#item' + i + '">' + esc(it.query) + '</a>' + (it.count > 1 ? ' <b>× ' + it.count + '</b>' : '') + '</td>' + apps.map(n => cell(at(it, n), i)).join('')
      + '<td>' + (mix[i] ? rs(round(mix[i].p.price * it.count)) + '<small>' + esc(mix[i].app.name) + '</small>' : '<span class="na">no exact match</span>') + '</td></tr>').join('')
    + '<tr class="total"><td>Basket total</td>' + totals.map(t => '<td class="' + (t === winner ? 'win' : '') + '">' + (t.n ? rs(t.sum) : '—')
      + '<small>' + (t === winner ? 'cheapest full basket' : t.n < DATA.length ? t.n + ' of ' + DATA.length + ' items' : 'all items') + '</small></td>').join('')
    + '<td>' + (mix.every(Boolean) ? rs(round(mix.reduce((s, e, i) => s + e.p.price * DATA[i].count, 0))) : '—') + '<small>buying each where cheapest</small></td></tr></table></div>'
    + '<p class="help">Green = cheapest for that item. ⚠ = not an exact match (hover to see why) and not counted; fix it with the buttons under each item. Click an item for its full results.</p>';
}
// ---- Real cart totals: for each app you tick, the tool empties its cart, adds these products and reads the bill and
// offers. With several ticked, the items stay only in the cheapest one's cart. LIVE is what it found (null until a tick).
let LIVE = null;
let readyOn = null; // once every cart is checked: the app to order on, or '' when there are notes to read first
const appNames = [...new Set(DATA.flatMap(it => it.apps.map(a => a.name)))];
const colorOf = name => DATA.flatMap(it => it.apps).find(a => a.name === name).color;
const got = name => DATA.map(it => entry(it.apps.find(a => a.name === name) || {}));
// You can tick every app that has a product in stock for each item; one that is not an exact match is marked as different.
const inStock = e => e && e.p.status === 'available';
// When an app would bring your whole list: its slowest item.
function appEta(name) {
  const etas = got(name).filter(inStock).map(e => e.p.eta).filter(Boolean), slow = etas.reduce((a, b) => (!a || b.mins > a.mins ? b : a), null);
  return etaHtml(slow) + (etas.some(x => x.text !== slow.text) ? '<small>its slowest item</small>' : '');
}
const ticked = name => !!(LIVE && !LIVE.mix && LIVE.apps && LIVE.apps[name]); // LIVE.mix: the carts hold your final cart instead
const jobOf = name => got(name).every(inStock) ? got(name).map((e, i) => ({ query: DATA[i].query, name: e.p.name, price: e.p.price, count: DATA[i].count, exact: !!ok(e) })) : [];
const r2 = n => rs(Math.round(n * 100) / 100);
const seenOn = o => o.day ? ' <span class="na2">seen ' + (o.day === new Date().toLocaleDateString('en-CA') ? 'today' : dayName(o.day)) + '</span>' : '';
const offerText = o => (o.kind === 'pct' ? o.value + '% off' + (o.max ? ' up to ' + rs(o.max) : '') : rs(o.value) + (o.promo ? ' cashback' : ' off'))
  + (o.bank ? ' with ' + o.bank + (o.cardType ? ' ' + o.cardType + ' card' : '') : o.promo ? '' : ' coupon') + (o.min ? ' above ' + rs(o.min) : '');
// Offers remembered from earlier carts, for what hasn't been read this time.
const readNow = name => !!(LIVE && LIVE.results[name] && LIVE.results[name].bill && !LIVE.results[name].error);
const remembered = name => ((OFFERS[name] || {}).offers || []).filter(o => o.from === 'cart' ? !readNow(name) : !(LIVE && LIVE.promos[name]));
const stackOf = name => readNow(name) ? !!LIVE.results[name].stack : !!(OFFERS[name] || {}).stack; // can a coupon and a card offer be combined there?
// Your own offers plus everything read from the carts and home pages this time, or remembered.
const walletNow = () => ({ cards: WALLET.cards, used: WALLET.used || {}, offers: WALLET.offers.concat(appNames.flatMap(remembered), LIVE ? Object.values(LIVE.results).flatMap(r => r.offers || []) : [], LIVE ? Object.values(LIVE.promos).flat() : []) });
function payRows() {
  const w = walletNow();
  return appNames.map(name => {
    // an app keeps the total read from its cart for as long as its own picks stay the same
    const items = got(name), job = jobOf(name), sent = LIVE && LIVE.apps && LIVE.apps[name];
    const same = job.length && sent && cartOf(job) === cartOf(sent), live = same && LIVE.results[name];
    if (!job.length) return { name, why: 'found nothing in stock for ' + DATA.filter((it, i) => !inStock(items[i])).map(it => it.query).join(', ') };
    const sum = Math.round(items.reduce((s, e, i) => s + e.p.price * DATA[i].count, 0) * 100) / 100;
    if (live && /^only \d/.test(live.error || '')) return { name, why: live.error }; // it won't sell you that many
    if (live && live.bill && !live.error) {
      const r = payBest(name, live.bill.items, live.bill.fees, w, live.stack);
      return { name, ...r, differs: items.filter(e => !ok(e)).map(e => e.p.note).join('; '), bill: live.bill, minOrder: live.bill.minOrder, short: Math.max(0, live.bill.minOrder - live.bill.items) };
    }
    if ((live && live.error) || !ticked(name)) {
      // no total from its cart (not ticked, or it could not be read): what it would cost with the fees and minimum order seen before
      const fee = feeFor(name, sum), minOrder = minOrderOf(name);
      return { name, ...payBest(name, sum, fee ? fee.fees : 0, w, stackOf(name)), [live ? 'est' : 'guess']: live ? live.error : true, noFee: !fee, minOrder, short: Math.max(0, minOrder - sum), differs: items.filter(e => !ok(e)).map(e => e.p.note).join('; ') };
    }
    return { name, ...payBest(name, sum, 0, w, stackOf(name)), step: same && LIVE.running ? LIVE.step[name] || 'waiting' : 'not checked: the tool has stopped, so search again' };
  });
}
// ---- Your final cart: any product from any app for each item. It starts as the cheapest app, after fees; MIX holds what
// you chose instead (by item: the app, and the product where it is not that app's own pick), for as long as this tab shows this
// search. The picks under each item, remembered for later searches, stay as they are.
const MIX_KEY = 'qcmix|' + (CART ? CART.token : location.pathname);
let MIX = JSON.parse(sessionStorage.getItem(MIX_KEY) || '{}'), startApp = null, mixShown = '';
const mixId = it => it.query.trim().toLowerCase();
const entryAt = (i, name) => entry(DATA[i].apps.find(a => a.name === name) || {});
const lowest = (i, names) => names.map(n => entryAt(i, n)).filter(ok).reduce((a, b) => (!a || b.p.price < a.p.price ? b : a), null);
// The app with everything you asked for at the lowest cost: one whose cart was read goes before an estimate, and one known to
// want a bigger order goes last.
function cheapestNow() {
  if (startApp && LIVE && LIVE.running) return startApp; // half-read carts would make it jump about
  return startApp = payRows().filter(r => !r.why && !r.step && !(r.bill && r.short) && !r.differs).sort((a, b) => !!b.bill - !!a.bill || (a.short > 0) - (b.short > 0) || !!a.noFee - !!b.noFee || a.net - b.net)[0] || null;
}
function chosenAt(i) {
  const m = MIX[mixId(DATA[i])], app = m && DATA[i].apps.find(a => a.name === m.app);
  if (!app || !m.name) return app ? entry(app) : null;
  const p = app.products.find(x => x.name === m.name);
  return p && { app, p, exact: true, mine: true };
}
// What is chosen for each item (null: nothing in stock matches it).
function mixList() {
  const mine = DATA.map((it, i) => { const e = chosenAt(i); return inStock(e) ? e : null; });
  const using = [...new Set(mine.filter(Boolean).map(e => e.app.name))], start = using.length ? null : cheapestNow();
  // an item you add later goes to an app you already use, if one has it: another app would mean another delivery fee
  return mine.map((e, i) => { if (e) return e; const s = start && entryAt(i, start.name); return ok(s) ? s : lowest(i, using) || lowest(i, appNames); });
}
function mixJobs() {
  const jobs = {};
  mixList().forEach((e, i) => { if (e) (jobs[e.app.name] ??= []).push({ query: DATA[i].query, name: e.p.name, price: e.p.price, count: DATA[i].count, exact: !!ok(e) }); });
  return jobs;
}
const setMix = names => { MIX = names; sessionStorage.setItem(MIX_KEY, JSON.stringify(MIX)); };
const mixNames = list => Object.fromEntries(list.flatMap((e, i) => (e ? [[mixId(DATA[i]), { app: e.app.name, name: e.mine ? e.p.name : '' }]] : [])));
function pickMix(i, value) {
  const [a, k] = value.split(':').map(Number), app = DATA[i].apps[a], own = app.pick === k && entry(app).exact;
  setMix({ ...mixNames(mixList()), [mixId(DATA[i])]: { app: app.name, name: own ? '' : app.products[k].name } }); // the other items stay where they are now
  render();
  refillSoon();
}
function presetMix(kind) {
  setMix(kind === 'each' ? mixNames(DATA.map((it, i) => lowest(i, appNames))) : {});
  render();
  refillSoon();
}
// The split suggestion's button: both carts are emptied, then each gets its share. It becomes your final cart.
function fillSplit() {
  const split = splitOrder();
  if (!split || (LIVE && LIVE.running) || searching) return;
  setMix(Object.fromEntries(split.parts.flatMap(x => x.items.map(y => [y.q.trim().toLowerCase(), { app: x.name, name: '' }]))));
  sendMix(true);
  render();
}
function mixPicker() {
  return '<div class="wrap"><table class="basket"><tr><th>Item</th><th>Product and app</th><th>Price</th><th>Delivery</th></tr>' + mixList().map((e, i) => {
    const it = DATA[i], low = lowest(i, appNames);
    return '<tr><td>' + esc(it.query) + (it.count > 1 ? ' <b>× ' + it.count + '</b>' : '') + '</td><td><select aria-label="Product for ' + esc(it.query) + '" onchange="pickMix(' + i + ',this.value)">'
      + (e ? '' : '<option selected disabled>Nothing in stock matches: choose a product</option>')
      + it.apps.map((app, a) => !app.products.length ? '' : '<optgroup label="' + esc(app.name) + '">' + app.products.map((p, k) => '<option value="' + a + ':' + k + '"' + (e && e.app === app && e.p === p ? ' selected' : '') + (p.status !== 'available' ? ' disabled' : '') + '>'
        + esc(app.name + ' · ' + rs(p.price) + ' · ' + p.name + (p.qty ? ' · ' + p.qty : '') + (p.eta && p.eta.late ? ' · 🔴 ' + p.eta.text : '') + (p.status !== 'available' ? ' (out of stock)' : '')) + '</option>').join('') + '</optgroup>').join('') + '</select>'
      + (e && !e.exact ? '<small class="na">⚠ not an exact match: ' + esc(e.p.note) + '</small>' : '') + '</td><td>' + (e ? r2(e.p.price * it.count) + (it.count > 1 ? '<small>' + it.count + ' × ' + rs(e.p.price) + '</small>' : '') : '—')
      + (e && low && low.p.price < e.p.price ? '<small>' + esc(low.app.name) + ' has one for ' + rs(low.p.price) + '</small>' : '') + '</td><td>' + (e ? etaHtml(e.p.eta) : '—') + '</td></tr>';
  }).join('') + '</table></div>';
}
// What each app's share costs: from its real cart once that holds exactly these items, until then with the fees seen before.
function mixRows() {
  const w = walletNow();
  return Object.entries(mixJobs()).map(([name, job]) => {
    const sum = Math.round(job.reduce((t, x) => t + x.price * x.count, 0) * 100) / 100;
    const same = LIVE && LIVE.apps && cartOf(LIVE.apps[name]) === cartOf(job), live = same && LIVE.results[name];
    if (live && live.bill && !live.error) return { name, job, ...payBest(name, live.bill.items, live.bill.fees, w, live.stack), bill: live.bill, minOrder: live.bill.minOrder, short: Math.max(0, live.bill.minOrder - live.bill.items) };
    const near = feeFor(name, sum), minOrder = minOrderOf(name);
    return { name, job, ...payBest(name, sum, near ? near.fees : 0, w, stackOf(name)), noFee: !near, minOrder, short: Math.max(0, minOrder - sum), err: live && live.error, step: LIVE && LIVE.mix && LIVE.running && !live ? LIVE.step[name] || 'waiting' : '' };
  });
}
function mixPay() {
  const rows = mixRows(), sum = f => rows.reduce((t, r) => t + f(r), 0), missing = DATA.length - sum(r => r.job.length);
  const mixing = LIVE && LIVE.mix, running = LIVE && LIVE.running, gone = !CART || (LIVE && LIVE.gone), about = rows.some(r => !r.bill) ? 'about ' : '', noFee = rows.some(r => r.noFee);
  const start = cheapestNow(), only = rows.length === 1 && rows[0], names = rows.map(r => r.name).join(' + '), net = sum(r => r.net);
  const inCart = !running && LIVE && LIVE.settled && !LIVE.gone && rows.length && rows.every(r => r.bill) && !missing && (mixing ? !cartsDiffer() && !LIVE.keepNote : only && only.name === LIVE.keep && !LIVE.keepNote);
  const gap = start && !start.noFee && !noFee && !missing && !(only && only.name === start.name) ? net - start.net : 0;
  return '<button onclick="presetMix(\'app\')">Back to the cheapest app' + (start ? ' (' + esc(start.name) + ')' : '') + '</button>' + (DATA.length > 1 ? '<button onclick="presetMix(\'each\')">Lowest price for each item</button>' : '')
    + (!rows.length ? '' : '<div class="wrap"><table class="basket"><tr><th>App</th><th>Items</th><th>Delivery & fees</th><th>Discount</th><th>You pay</th><th>Cashback later</th><th>Effective cost</th></tr>' + rows.map(r =>
      '<tr><td><span class="dot" style="display:inline-block;background:' + colorOf(r.name) + '"></span> <b>' + esc(r.name) + '</b><small>' + r.job.map(x => esc(x.query) + (x.count > 1 ? ' × ' + x.count : '')).join(', ') + '</small>'
      + (r.step ? '<small>⏳ ' + esc(r.step) + '</small>' : '') + (r.err ? '<small class="na">estimate: its cart could not be checked (' + esc(r.err) + ')</small>' : '') + (r.short ? '<small class="na">⚠ ' + r2(r.short) + ' below its ' + rs(r.minOrder) + ' minimum order</small>' : '') + '</td><td>' + r2(r.items) + '</td><td>'
      + (r.bill ? (r.fees ? r2(r.fees) : 'FREE') : r.noFee ? 'not known' : 'about ' + r2(r.fees)) + '</td><td>' + (r.used.map(o => esc(offerText(o)) + ' <b>−' + r2(offerValue(o, r.items)) + '</b>').join('<br>') || '—') + '</td><td>' + r2(r.now) + (r.card ? '<small>' + esc(r.card.name) + '</small>' : '') + '</td><td>'
      + (r.back || r.promoBack ? r2(r.back + r.promoBack) : '—') + '</td><td><b>' + r2(r.net) + '</b></td></tr>').join('')
      + '<tr class="total"><td>Total' + (rows.length > 1 ? ', ' + rows.length + ' apps' : '') + '</td><td>' + r2(sum(r => r.items)) + '</td><td>' + (noFee ? 'not all known' : about + r2(sum(r => r.fees))) + '</td><td>' + (sum(r => r.off) ? '−' + r2(sum(r => r.off)) : '—') + '</td><td>' + r2(sum(r => r.now)) + '</td><td>' + (sum(r => r.back + r.promoBack) ? r2(sum(r => r.back + r.promoBack)) : '—') + '</td><td class="win">' + r2(net) + '</td></tr></table></div>')
    + (noFee ? '<p class="help">Some delivery fees are not known yet, so the real total will be higher. Put the items in the cart to see it.</p>' : '')
    + (Math.abs(gap) >= 1 ? '<p class="help">' + (gap > 0 ? '⚠ ' + r2(gap) + ' more than' : '✅ ' + r2(-gap) + ' less than') + ' buying everything on ' + esc(start.name) + ' (' + (start.bill ? '' : 'about ') + r2(start.net) + ').</p>' : '')
    + (missing ? '<p class="help">⚠ ' + missing + ' item' + (missing > 1 ? 's have' : ' has') + ' no product chosen, so ' + (missing > 1 ? 'they are' : 'it is') + ' left out.</p>' : '')
    + (mixing && !running && LIVE.keepNote ? '<p class="help">⚠ ' + esc(LIVE.keepNote) + '</p>' : '')
    + (gone || !rows.length ? '' : inCart ? '<p class="winner">✅ These items are in the cart on ' + esc(names) + '.</p>'
      : '<button class="go" onclick="sendMix(true)"' + (running || searching ? ' disabled' : '') + '>🛒 ' + (running ? 'Working on the carts…' : 'Put these in the cart on ' + esc(names)) + '</button><p class="help">This empties ' + (rows.length > 1 ? 'those carts' : 'that cart') + ' first, then adds these items, reads the real fees and offers, and works out the total again. ' + (mixing ? 'Later changes here go to the carts by themselves.' : 'Items the tool put in other apps\' carts are taken out.') + '</p>');
}
function drawMix() {
  const html = mixPicker();
  if (html !== mixShown) document.getElementById('mixpick').innerHTML = mixShown = html; // so an open dropdown is left alone while a check runs
  document.getElementById('mixpay').innerHTML = mixPay();
}
// empty: you pressed a button to fill the carts, so they are emptied first. Later changes alter only what differs.
function sendMix(empty = false) {
  if (!CART) return;
  setMix(mixNames(mixList())); // from here on these stay put, whichever app turns out cheapest
  const apps = mixJobs(), old = (LIVE && LIVE.apps) || {};
  if (!Object.keys(apps).length) return;
  // still to compare with, once those carts are emptied (once each: this runs at every change)
  for (const [n, r] of Object.entries((LIVE && LIVE.results) || {})) if (r.bill && !r.error && !(FEES[n] ??= []).some(f => f.items === r.bill.items && f.fees === r.bill.fees)) FEES[n].push(r.bill);
  LIVE = { promos: {}, ...LIVE, mix: true, apps, step: { ...(LIVE && LIVE.step) }, results: { ...(LIVE && LIVE.results) } };
  for (const n of Object.keys(apps)) if (empty || cartOf(apps[n]) !== cartOf(old[n]) || (LIVE.results[n] || {}).error) { delete LIVE.results[n]; LIVE.step[n] = 'waiting'; }
  tellTool({ mix: true, apps, empty });
}
// Do the carts hold something else than the page now says?
const cartsDiffer = () => { const want = LIVE.mix ? mixJobs() : null; return [...new Set(Object.keys(LIVE.apps).concat(Object.keys(want || {})))].some(n => cartOf(want ? want[n] : jobOf(n)) !== cartOf(LIVE.apps[n])); };
function offersTable() {
  const all = payRows(), done = all.filter(r => r.bill).sort((a, b) => (a.short > 0) - (b.short > 0) || !!a.differs - !!b.differs || a.net - b.net);
  // below the app's minimum order (it would not take it) or fees not known (the cost is too low): last
  const guess = all.filter(r => r.guess).sort((a, b) => (a.short > 0) - (b.short > 0) || a.noFee - b.noFee || !!a.differs - !!b.differs || a.net - b.net);
  const mixing = LIVE && LIVE.mix, any = appNames.some(ticked), est = all.filter(r => r.est), waiting = all.filter(r => r.step), failed = all.filter(r => r.why);
  const best = mixing ? null : done.find(r => !r.short), running = LIVE && LIVE.running;
  const redo = running && (LIVE.settled || LIVE.read), busy = waiting.map(r => r.name).join(', ');
  // everything is read and tidied: flashes a few times, then stays. Not in a saved page, whose carts may have changed since.
  const finished = (any || mixing) && CART && LIVE.settled && !running && !LIVE.gone && !searching;
  readyOn = !finished ? null : mixing ? (LIVE.keepNote ? '' : Object.keys(LIVE.apps).join(' + ')) : best && LIVE.keep === best.name && !LIVE.keepNote ? best.name : '';
  const ready = !finished ? '' : readyOn ? '<div class="ready">✅ Ready to order on ' + esc(readyOn) + '</div>' : '<div class="ready check">All checks finished. Read the notes below before you order.</div>';
  const invite = any || !CART || (LIVE && LIVE.gone) ? '' : mixing ? '<p class="winner">🛒 The carts follow <a href="#mix">Your final cart</a>, below.<small>Ticking an app here goes back to comparing: your whole list goes in its cart, and the others are emptied.</small></p>' : '<p class="winner">🛒 ' + (guess[0] ? 'Cheapest by estimate: <b>' + esc(guess[0].name) + '</b>, about <b>' + r2(guess[0].net) + '</b>' + (guess[0].noFee ? ' before delivery fees' : '') + (guess[0].short ? ', but that is below its ' + rs(guess[0].minOrder) + ' minimum order' : '') + '. ' : '') + 'Tick an app to add to its cart.'
    + '<small>Ticking empties that app\'s cart, adds your items and reads the real fees and offers. Tick several and your items stay only in the cheapest. To buy from more than one app, use <a href="#mix">Your final cart</a>.</small></p>';
  const head = (LIVE && LIVE.gone ? '<p class="help">The tool has stopped (it waits 30 minutes after a search). Search again to fill a cart.</p>' : '') + invite + ready
    + (running ? '<p class="status2">⏳ ' + (LIVE.moving ? 'Putting your items in ' + esc(LIVE.moving) + '\'s cart' + (mixing ? '.' : ', now the cheapest.') : mixing ? 'Filling your final cart and reading the delivery fees and offers.' : busy ? 'Filling the cart on ' + esc(busy) + ' and reading the delivery fees and offers.' : 'Tidying up: your items stay only in the cheapest app\'s cart.') + ' Leave the other Chrome window alone until it finishes.</p>' : '')
    + (best ? '<p class="winner">' + (redo && !LIVE.read ? 'Cheapest so far: <b>' : done.length > 1 ? '✅ Cheapest of the ' + done.length + ' you ticked: <b>' : '✅ <b>') + esc(best.name) + '</b>, effectively <b>' + r2(best.net) + '</b>' + (best.card ? ', paying with ' + esc(best.card.name) : '') + '.<small>'
      + (redo ? '' : (LIVE.keep === best.name && !LIVE.gone ? 'Your items are waiting in its cart' + (LIVE.keepNote || done.length < 2 ? '. ' : '; the tool took them back out of the other apps. ') + 'Check the cart and pay there yourself. ' : '') + esc(LIVE.keepNote || '')) + '</small></p>' : '')
    + (best && best.differs && !running ? '<p class="help">⚠ ' + esc(best.name) + ' does not have every item exactly as you asked: ' + esc(best.differs) + '.</p>' : '')
    // an app that could beat the winner, or has the exact items the winner lacks, but whose cart could not be read
    + (running ? '' : est.filter(r => !r.differs && best && (best.differs || r.net < best.net)).map(r => '<p class="help">⚠ <b>' + esc(r.name) + '</b> has every item you asked for, at about ' + r2(r.net) + ', but the tool could not check its cart. Look there before you pay.</p>').join(''));
  const canTick = CART && !(LIVE && LIVE.gone);
  // every app whose cart can take your whole list (an item out of stock leaves it out)
  const tickable = done.concat(est, waiting, guess).map(r => r.name).filter(n => jobOf(n).length), allOn = tickable.every(ticked);
  const allBtn = canTick && tickable.length > 1 ? '<p class="allapps"><button onclick="tickAll(' + !allOn + ')"' + (searching || running ? ' disabled' : '') + '>'
    + (allOn ? '✕ Untick all apps' : '🛒 Add to cart on all ' + tickable.length + ' apps') + '</button> <small>' + (allOn ? 'Takes your items out of every cart.' : 'Fills them all; your items then stay only in the cheapest.') + '</small></p>' : '';
  const row = r => '<tr>' + (canTick ? '<td class="tick"><input type="checkbox" aria-label="Add to cart on ' + esc(r.name) + '" data-app="' + esc(r.name) + '"' + (ticked(r.name) ? ' checked' : '') + (searching ? ' disabled' : '') + '></td>' : '') + '<td><span class="dot" style="display:inline-block;background:' + colorOf(r.name) + '"></span> ' + esc(r.name) + (r === best && done.length > 1 ? ' <span class="best">Best</span>' : '') + (r.est ? '<small class="na">estimate: its cart could not be checked (' + esc(r.est) + ')</small>' : '') + (r.differs ? '<small class="na">⚠ not the same item: ' + esc(r.differs) + '</small>' : '') + '</td><td>' + r2(r.items) + '</td><td>'
    + (r.est || r.guess ? (r.noFee ? 'not known' : 'about ' + r2(r.fees)) + '' : r.bill ? (r.fees ? r2(r.fees) : 'FREE') + '<small>' + r.bill.feeLines.filter(f => f.amount).map(f => esc(f.name) + ' ' + r2(f.amount)).join('<br>')
        + (r.bill.freeDelivery && r.fees ? '<br>free delivery if you add ' + r2(r.bill.freeDelivery) : '') + '</small>' : '<small>⏳ ' + esc(r.step) + '</small>') + '</td><td>' + appEta(r.name) + '</td><td>'
    + (r.used.map(o => esc(offerText(o)) + ' <b>−' + r2(offerValue(o, r.items)) + '</b>' + seenOn(o)).join('<br>') || '—')
    + (r.next && r.bill ? '<small>Add ' + r2(r.next.more) + ' more: ' + esc(offerText(r.next.o)) + '</small>' : '') + '</td><td>' + (r.card ? esc(r.card.name) + ' <span class="na2">' + r.rate + '%</span>' : 'any') + '</td><td>' + r2(r.now) + '</td><td>'
    + (r.back || r.promoBack ? '<span title="' + [r.promoBack ? esc(r.name) + ' ' + r2(r.promoBack) + (r.promo && r.promo.day ? ' (remembered)' : '') : '', r.back ? 'card ' + r2(r.back) : ''].filter(Boolean).join(' + ') + '">' + r2(r.back + r.promoBack) + (r.promoBack ? ' <span class="na2">incl. ' + r2(r.promoBack) + ' from the app</span>' : '') + '</span>' : '—')
    + '</td><td class="' + (r === best ? 'win' : '') + '"><b>' + r2(r.net) + '</b>' + (r.short ? '<small class="na">below the ' + rs(r.minOrder) + ' minimum order</small>' : '') + '</td></tr>';
  return head + (mixing ? '' : biggerBox(best, done) + splitBox(best)) + (done.length || est.length || waiting.length || guess.length ? allBtn + '<div class="wrap"><table class="basket"><tr>' + (canTick ? '<th>Add to cart</th>' : '') + '<th>App</th><th>Items</th><th>Fees</th><th>Delivery</th><th>Discount</th><th>Pay with</th><th>You pay</th><th>Cashback</th><th>Effective cost</th></tr>'
    + done.concat(est, waiting, guess).map(row).join('') + '</table></div>' : '')
    + (failed.length ? '<p class="help">Not compared: ' + failed.map(r => '<b>' + esc(r.name) + '</b> (' + esc(r.why) + ')').join(' · ') + '</p>' : '')
    + '<p class="help">Delivery = what each app said when you searched; red = more than an hour. JioMart is searched in its Quick section; what Quick does not have comes from its slower Shop All, with the exact day only for the product the tool picked.</p>'
    + '<p class="help">Effective cost = items + delivery and fees − discount − cashback. Many card offers work only once per card. If you have had one already, press “I’ve used this” next to it below.</p>'
    + '<details class="help"><summary>💳 What each of your cards gives back</summary><ul>' + WALLET.cards.map(c => '<li><b>' + esc(c.name) + '</b>: counted as ' + c.rate + '%'
      + (c.special && c.special.app && c.special.rate ? ', ' + c.special.rate + '% on ' + esc(c.special.app) : '') + (c.note ? '. ' + esc(c.note) : '') + '</li>').join('') + '</ul></details>';
}
// App-wide cashback and the card offers you can use, each with how far this cart is from it.
function dealsBox() {
  const w = walletNow(), rows = LIVE && LIVE.mix ? mixRows() : payRows();
  const groups = appNames.map(name => {
    const r = rows.find(x => x.name === name) || {}, items = r.items ?? r.sum;
    const list = w.offers.filter(o => (o.app === name || o.app === 'Any') && w.cards.concat([null]).some(c => fits(c, o))).sort((a, b) => !!b.promo - !!a.promo || a.min - b.min)
      .filter((o, i, all) => !o.promo || all.findIndex(x => x.promo && offerText(x) === offerText(o)) === i); // in the cart and on the home page: once
    const live = LIVE && LIVE.results[name], texts = new Set(list.map(o => o.text));
    const others = ((live && live.seen) || []).concat(LIVE ? (LIVE.promos[name] || []).map(o => o.text) : []).filter((t, i, all) => !texts.has(t) && all.indexOf(t) === i);
    if (!list.length && (!live || (!live.bill && !others.length))) return '';
    const img = (list.find(o => o.img) || {}).img;
    const days = list.map(o => o.day).filter(Boolean).sort();
    return '<div class="deal"><b><span class="dot" style="display:inline-block;background:' + colorOf(name) + '"></span> ' + esc(name) + '</b>' + (days.length ? ' <span class="none">remembered, as seen ' + (days[0] === new Date().toLocaleDateString('en-CA') ? 'today' : 'on ' + dayName(days[0])) + '</span>' : '')
      + list.slice(0, 8).map(o => { const key = offerKey(o), gone = usedOn(w.used, o);
        const link = o.promo || !CART || (LIVE && LIVE.gone) ? '' : '<button class="use" data-key="' + esc(key) + '">' + (gone ? 'undo' : 'I\'ve used this') + '</button>';
        if (gone) return '<span class="chip used"><s>' + esc(offerText(o)) + '</s> used ' + dayName(gone) + link + '</span>';
        const used = r.promo === o || (r.used || []).includes(o), more = items == null ? null : o.min - items;
        return '<span class="chip' + (used ? ' on' : '') + (o.promo ? ' promo' : '') + '">' + esc(offerText(o)) + (used ? ' ✓ counted' : more > 0 ? ' · add ' + r2(more) : '') + link + '</span>'; }).join('')
      + (list.length ? '' : '<span class="none">' + (others.length ? 'Nothing for your cards and items.' : 'No offers shown in its cart.') + '</span>')
      + (others.length ? '<details><summary>' + others.length + ' other offer' + (others.length > 1 ? 's' : '') + ' you can\'t use here (other cards, wallets or products)</summary><ul>' + others.map(t => '<li>' + esc(t) + '</li>').join('') + '</ul></details>' : '')
      + (img ? '<details><summary>see the app\'s banner</summary><img src="' + esc(img) + '" referrerpolicy="no-referrer"></details>' : '') + '</div>';
  }).join('');
  return groups || '<p class="help">' + (LIVE && LIVE.running ? 'Reading each app\'s offers…' : 'No offers found yet that your cards can use.') + '</p>';
}
// The tool keeps running for 30 minutes after a search; the page asks it to fill a cart and watches its progress.
const ask = (path, body) => fetch(path, { method: 'POST', body: JSON.stringify({ token: CART.token, ...body }) }).then(r => { if (!r.ok) throw new Error(r.status); return r.json(); });
// "I've used this" on an offer: it stops counting, here and in later searches, until you undo it.
document.getElementById('deals').addEventListener('click', async e => {
  const key = e.target.dataset && e.target.dataset.key;
  if (!key) return;
  const used = { ...WALLET.used }, on = !usedKeys(key).some(k => used[k]);
  if (on) used[key] = new Date().toLocaleDateString('en-CA'); else for (const k of usedKeys(key)) delete used[k];
  WALLET.used = used;
  renderPay();
  const n = ++sent;
  try { const s = await ask('/used', { key, used: on }); if (n === sent && s.apps) LIVE = s; } catch { if (LIVE) { LIVE.running = false; LIVE.gone = true; } }
  renderPay();
  watch();
});
// The cheapest way to buy the list from two apps. Fees for part of the list come from real carts seen before: the largest
// one that was no bigger than this, since fees only fall as a cart grows. No such cart seen = not suggested.
const seenFees = name => (FEES[name] || []).concat(LIVE && LIVE.results[name] && LIVE.results[name].bill && !LIVE.results[name].error ? [LIVE.results[name].bill] : []);
// The fees for a cart of that many rupees: those of the largest cart seen that was no bigger (null: none that small). And the
// smallest order the app takes, as far as its carts have shown.
const feeFor = (name, sum) => seenFees(name).filter(f => f.items <= sum).sort((a, b) => b.items - a.items)[0] || null;
const minOrderOf = name => Math.max(0, ...seenFees(name).map(f => f.minOrder || 0));
let splitKey = '', splitFound = null;
function splitOrder() {
  if (DATA.length < 2) return null;
  const w = walletNow(), at = appNames.map(n => got(n).map(e => (ok(e) ? e.p : null)));
  const key = JSON.stringify([DATA.map(it => it.count), at.map(l => l.map(p => p && [p.name, p.price])), w, appNames.map(seenFees)]);
  if (key === splitKey) return splitFound;
  const memo = {}, N = DATA.length;
  const pay = (a, sum) => {
    const name = appNames[a], v = Math.round(sum * 100) / 100, k = a + ':' + v;
    if (k in memo) return memo[k];
    const near = feeFor(name, v);
    if (!near || v < minOrderOf(name)) return memo[k] = null;
    return memo[k] = payBest(name, v, near.fees, w, stackOf(name));
  };
  let best = null;
  for (let a = 0; a < at.length; a++) for (let b = a + 1; b < at.length; b++) {
    if (!at[a].every((p, i) => p || at[b][i])) continue;
    // every way to share the items out; for long lists just each item where it is cheaper
    const masks = N <= 10 ? Array.from({ length: 2 ** N - 2 }, (_, m) => m + 1) : [at[a].reduce((m, p, i) => m + (p && (!at[b][i] || p.price <= at[b][i].price) ? 2 ** i : 0), 0)];
    for (const m of masks) {
      let sa = 0, sb = 0, can = true;
      for (let i = 0; i < N && can; i++) { const inA = Math.floor(m / 2 ** i) % 2, p = inA ? at[a][i] : at[b][i]; if (!p) can = false; else if (inA) sa += p.price * DATA[i].count; else sb += p.price * DATA[i].count; }
      if (!can || !sa || !sb) continue;
      const x = pay(a, sa), y = pay(b, sb);
      if (x && y && (!best || x.net + y.net < best.net - 0.001)) best = { net: x.net + y.net, parts: [[a, x, 1], [b, y, 0]].map(([k, r, side]) => ({ name: appNames[k], r, items: DATA.map((it, i) => i).filter(i => Math.floor(m / 2 ** i) % 2 === side).map(i => ({ q: DATA[i].query, count: DATA[i].count, p: at[k][i] })) })) };
    }
  }
  splitKey = key;
  return splitFound = best;
}
function splitBox(best) {
  if (DATA.length < 2 || (LIVE && LIVE.running && !(LIVE.read || LIVE.settled))) return '';
  // compared with the cheapest app that has it all and takes an order this size, ticked or not
  const s = splitOrder();
  const whole = payRows().filter(r => !r.why && !r.step && !r.short && !r.differs);
  const one = whole.filter(r => !r.noFee).sort((a, b) => a.net - b.net)[0];
  if (!one && whole.length) return ''; // its fees aren't known, so neither is the saving
  if (!s || (one && s.net > one.net - 1)) return best ? '<p class="help">🔀 Splitting the list between two apps ' + (s ? 'is not cheaper: ' + r2(s.net) + ' at best' : 'could not be worked out: no fees seen yet for carts that small') + '.</p>' : '';
  const names = s.parts.map(x => esc(x.name)).join(' and '), busy = searching || (LIVE && LIVE.running);
  return '<div class="split">🔀 <b>' + (one ? 'Better to split this order: about ' + r2(one.net - s.net) + ' less' : 'Split this order: no single app can take the whole list') + '</b><br>'
    + 'Buy from ' + names + ' for about <b>' + r2(s.net) + '</b>' + (one ? ' in all, instead of ' + (one.bill ? '' : 'about ') + r2(one.net) + ' on ' + esc(one.name) : ' in all') + '.'
    + '<div class="parts">' + s.parts.map(x => '<div><span class="dot" style="display:inline-block;background:' + colorOf(x.name) + '"></span> <b>' + esc(x.name) + '</b>, ' + r2(x.r.net) + '<ul>' + x.items.map(i => '<li>' + (i.count > 1 ? i.count + ' × ' : '') + esc(i.p.name) + (i.p.qty ? ' · ' + esc(i.p.qty) : '') + ', ' + rs(i.p.price) + '</li>').join('')
      + '</ul><small>' + r2(x.r.items) + ' + ' + (x.r.fees ? r2(x.r.fees) + ' fees' : 'no fees') + (x.r.off ? ' − ' + r2(x.r.off) + ' offer' : '') + (x.r.back + x.r.promoBack ? ' − ' + r2(x.r.back + x.r.promoBack) + ' cashback' : '') + (x.r.card ? ', paying with ' + esc(x.r.card.name) : '') + '</small></div>').join('') + '</div>'
    + (CART && !(LIVE && LIVE.gone) ? '<button class="go" onclick="fillSplit()"' + (busy ? ' disabled' : '') + '>🛒 Empty both carts and split it: ' + names + '</button>' : '')
    + '<small>' + (CART && !(LIVE && LIVE.gone) ? 'Items the tool put in other apps\' carts are taken out. ' : '') + 'Fees and offers are estimates until the carts are filled.</small></div>';
}
// "Add ₹40 more and pay less": where a slightly bigger cart costs less in all than the cheapest one does now. It only goes
// by what today's bill says about free delivery and the minimum order, and by the offers' own minimums: fees change with
// the hour, so a fee seen another day could promise a saving that isn't there.
function bigger(best, rows) {
  const w = walletNow();
  let found = null;
  for (const r of rows) {
    if (r.differs && !(best && best.differs)) continue;
    const bill = r.bill, stack = LIVE.results[r.name].stack;
    const at = add => { // the cost with that many rupees more in the cart
      const free = bill.freeDelivery && add >= bill.freeDelivery ? bill.feeLines.filter(f => /deliver|^fees$/i.test(f.name)).reduce((s, f) => s + f.amount, 0) : 0;
      return payBest(r.name, r.items + add, Math.max(0, r.fees - free), w, stack);
    };
    const steps = [bill.freeDelivery].concat(w.offers.filter(o => o.app === r.name || o.app === 'Any').map(o => (o.min || 0) - r.items));
    for (const step of steps) {
      if (!(step > 0)) continue;
      const more = Math.ceil(Math.max(step, r.short)), then = at(more);
      if (!best || then.net > best.net - 1 || (found && then.net >= found.then.net - 0.001)) continue;
      // one more of something on your list that still comes out cheaper
      const extra = got(r.name).map((e, i) => ({ q: DATA[i].query, price: e.p.price })).filter(x => x.price >= more).sort((a, b) => a.price - b.price)[0];
      const withIt = extra && at(extra.price);
      found = { r, more, then, free: bill.freeDelivery && more >= bill.freeDelivery && r.fees, extra: withIt && withIt.net < best.net - 1 ? { ...extra, net: withIt.net } : null };
    }
  }
  return found;
}
function biggerBox(best, rows) {
  if (!LIVE || LIVE.running) return '';
  const h = bigger(best, rows);
  if (!h) return '';
  const gains = (h.free ? ['cheaper delivery'] : []).concat(h.then.used.concat(h.then.promo || []).filter(o => !h.r.used.includes(o) && o !== h.r.promo).map(offerText));
  return '<div class="split">💡 <b>Add ' + r2(h.more) + ' more on ' + esc(h.r.name) + ' and pay less in all: about ' + r2(h.then.net) + ' instead of ' + r2(best.net) + '</b>'
    + '<small>' + (gains.length ? 'You would get: ' + gains.map(esc).join(' + ') + '. ' : '') + (h.extra ? 'For example one more “' + esc(h.extra.q) + '” (' + rs(h.extra.price) + '): about ' + r2(h.extra.net) + '. ' : '')
    + (h.r === best ? 'Add it in the cart yourself' : 'Your items are in the ' + esc(best.name) + ' cart, so you would have to add everything on ' + esc(h.r.name) + ' yourself') + ', and check the total before you pay.</small></div>';
}
// ---- Your list: change it here. Only new or reworded items are searched; the others keep their results and your picks.
let searching = null, editing = -1, refill = 0;
const listText = it => it.query + (it.count > 1 ? ' x' + it.count : '');
const whatFor = s => s.apps ? s.apps.join(', ') + (s.late ? ', which is slow to answer, for ' : ' again for ') + s.items.join(', ') : s.items.join(', ');
const listMsg = text => { document.getElementById('listmsg').textContent = text; };
function drawList() {
  const box = document.getElementById('list');
  if (!box) return;
  const off = searching || (LIVE && LIVE.gone) ? ' disabled' : '';
  box.innerHTML = DATA.map((it, i) => {
    const b = (act, label, title, no) => '<button data-i="' + i + '" data-act="' + act + '" title="' + title + '"' + (no ? ' disabled' : off) + '>' + label + '</button>';
    return i === editing ? '<div><input id="edititem" value="' + esc(it.query) + '" autocomplete="off"' + off + '>' + b('save', 'Search', 'Search this instead') + b('cancel', 'Cancel', 'Keep it as it was') + '</div>'
      : '<div><span>' + esc(it.query) + '</span>' + b('less', '−', 'One less', it.count < 2) + '<b>' + it.count + '</b>' + b('more', '+', 'One more', it.count > 19)
        + b('edit', '✎', 'Change this item') + b('remove', '✕', DATA.length < 2 ? 'The only item: edit it instead' : 'Take it off the list', DATA.length < 2) + '</div>';
  }).join('');
  for (const e of document.querySelectorAll('#addform input, #addform button, #retry button')) e.disabled = !!off;
}
// Sends the whole list, as text. The page reloads once the tool has the results for it.
function sendList(texts) {
  searching = {};
  listMsg('Updating your list…');
  render();
  followSearch(ask('/list', { list: texts.join(', ') }));
}
// Searches these apps again; the page reloads if they found something.
function retryApps(names) {
  searching = {};
  listMsg('Searching ' + names.join(', ') + ' again…');
  render();
  followSearch(ask('/retry', { apps: names }));
}
async function followSearch(reply) {
  try {
    let s = await reply;
    while (s.searching) {
      searching = s.searching;
      drawBar();
      listMsg('⏳ ' + (s.searching.waiting ? 'Waiting for the cart check to finish, then searching ' : 'Searching ') + whatFor(s.searching) + (s.searching.waiting ? '' : ': ' + s.searching.done + ' of ' + s.searching.total + ' app searches done') + '. ' + (s.searching.apps ? 'The other apps stay as they are.' : 'The rest of your list stays as it is.'));
      await new Promise(r => setTimeout(r, 1500));
      s = await ask('/state');
    }
    if (s.version !== CART.version) return location.reload();
    listMsg(s.searchError || '');
  } catch { listMsg('The tool has stopped (it waits 30 minutes after a search). ' + AGAIN); }
  searching = null; editing = -1;
  render();
}
// A different quantity needs no search: the totals change at once, and the carts you ticked are filled again.
async function setCount(it, n) {
  it.count = n;
  render();
  try { CART.version = (await ask('/list', { list: DATA.map(listText).join(', ') })).version; } catch { listMsg('The tool has stopped, so only the totals on this page changed.'); return; }
  refillSoon();
}
function refillSoon() { clearTimeout(refill); refill = setTimeout(refillCarts, 1200); } // after your last press
// Fills the ticked carts that no longer hold what the list says.
function refillCarts() {
  if (LIVE && LIVE.mix) { if (cartsDiffer()) sendMix(); return; }
  for (const [name, items] of Object.entries((LIVE && LIVE.apps) || {})) if (cartOf(jobOf(name)) !== cartOf(items)) fillCart(name, jobOf(name));
}
function saveEdit() {
  const it = DATA[editing], text = document.getElementById('edititem').value.trim();
  if (!text || text === it.query) { editing = -1; return drawList(); }
  sendList(DATA.map((x, i) => i !== editing ? listText(x) : /\s[x×]\s*\d{1,2}$/i.test(text) ? text : listText({ query: text, count: it.count })));
}
if (CART) {
  document.getElementById('list').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    const i = +b.dataset.i, it = DATA[i], act = b.dataset.act;
    if (act === 'less' || act === 'more') setCount(it, it.count + (act === 'more' ? 1 : -1));
    else if (act === 'remove') sendList(DATA.filter(x => x !== it).map(listText));
    else if (act === 'save') saveEdit();
    else { editing = act === 'edit' ? i : -1; drawList(); if (act === 'edit') document.getElementById('edititem').select(); }
  });
  document.getElementById('list').addEventListener('keydown', e => {
    if (e.target.id !== 'edititem') return;
    if (e.key === 'Enter') saveEdit();
    else if (e.key === 'Escape') { editing = -1; drawList(); }
  });
  document.getElementById('retry').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (b) retryApps(b.dataset.retry.split('|'));
  });
  document.getElementById('addform').addEventListener('submit', e => {
    e.preventDefault();
    const key = t => t.toLowerCase().replace(/\s+[x×]\s*\d{1,2}$/, '').replace(/\s+/g, ' ');
    const typed = document.getElementById('additem').value.split(/[,;]/).map(t => t.trim()).filter(Boolean);
    const add = typed.filter(t => !DATA.some(it => key(it.query) === key(t)));
    if (add.length) sendList(DATA.map(listText).concat(add));
    else if (typed.length) listMsg('That is already on your list: press + for one more.');
  });
}
const AGAIN = window.PHONE ? 'Press “New search” to search again.' : 'Click the desktop icon to search again.';
// This page is in your everyday Chrome, but you are signed in to the apps in the tool's own Chrome: open their pages there.
// Instamart's stay here. If the tool has stopped, a link opens here as usual.
document.addEventListener('click', e => {
  const a = e.target.closest('a[target=_blank]');
  if (!a || !CART || window.PHONE || (LIVE && LIVE.gone) || /(^|\.)swiggy\.com$/.test(a.hostname)) return; // on your phone: open it there
  e.preventDefault();
  ask('/open', { url: a.href }).catch(() => window.open(a.href));
});
let sent = 0, watching = false; // sent: so an answer from before your latest pick is never shown
document.getElementById('offers').addEventListener('change', e => {
  const name = e.target.dataset.app;
  if (name) fillCart(name, e.target.checked ? jobOf(name) : []);
});
// You ticked an app, or changed its pick while ticked: fill its cart with these items. No items = unticked: take them out.
function fillCart(name, items) { fillApps({ [name]: items }); }
// The button above the table: ticks every app not yet ticked, or unticks them all.
function tickAll(on) {
  const names = [...new Set(payRows().filter(r => r.bill || r.est || r.step || r.guess).map(r => r.name))].filter(n => jobOf(n).length && ticked(n) !== on);
  if (names.length) fillApps(Object.fromEntries(names.map(n => [n, on ? jobOf(n) : []])));
}
function fillApps(apps) {
  if (!CART) return;
  LIVE = LIVE || { step: {}, results: {}, promos: {} };
  LIVE.apps = LIVE.mix ? {} : { ...LIVE.apps };
  LIVE.mix = false;
  for (const [name, items] of Object.entries(apps)) {
    if (items.length) LIVE.apps[name] = items; else delete LIVE.apps[name];
    delete LIVE.results[name];
    LIVE.step[name] = 'waiting';
  }
  tellTool({ apps });
}
async function tellTool(job) {
  const n = ++sent;
  LIVE.running = true; // at once, so the page doesn't say it is ready while the tool hears about it
  renderPay();
  try { const s = await ask('/compare', job); if (n === sent) LIVE = s; } catch { LIVE.running = false; LIVE.gone = true; }
  renderPay();
  watch();
}
async function watch() {
  if (watching) return;
  watching = true;
  while (LIVE && LIVE.running) {
    await new Promise(r => setTimeout(r, 2000));
    const n = sent;
    try { const s = await ask('/state'); if (n === sent) LIVE = s; } catch { LIVE.running = false; LIVE.gone = true; LIVE.keepNote = 'The tool stopped before finishing: check each cart yourself.'; }
    renderPay();
  }
  watching = false;
}
// How far one ticked app is, 0 to 1, from the step it reports.
function stepShare(name) {
  if (LIVE.results[name]) return 1;
  const s = LIVE.step[name] || '', m = s.match(/^adding (\d+) of (\d+)/);
  return m ? 0.2 + 0.5 * (m[1] - 1) / m[2] : /^emptying/.test(s) ? 0.1 : /^(reading|taking out)/.test(s) ? 0.75 : 0.03;
}
function drawBar() {
  if (!CART) return; // a saved page: nothing is going on behind it
  if (LIVE && LIVE.gone) return setBar('stopped', 0, 'The tool has stopped. ' + AGAIN);
  if (searching) return setBar('busy', searching.total ? Math.max(3, 100 * searching.done / searching.total) : 3, searching.waiting ? 'Finishing the cart check, then searching ' + (searching.apps ? searching.apps.join(', ') + ' again.' : 'your new items.') : searching.items ? 'Searching ' + whatFor(searching) + '.' : 'Updating your list.');
  if (LIVE && LIVE.running) {
    const apps = Object.keys(LIVE.apps || {}), left = apps.filter(n => !LIVE.results[n]);
    return setBar('busy', left.length ? 95 * apps.reduce((t, n) => t + stepShare(n), 0) / apps.length : 97,
      left.length ? 'Filling the cart on ' + left.join(', ') + '. Leave the other Chrome window alone.' : LIVE.moving ? 'Putting your items in ' + LIVE.moving + "'s cart" + (LIVE.mix ? '.' : ', the cheapest.') : 'Tidying up the carts.');
  }
  // you changed a quantity: the cart follows in a moment
  if (readyOn !== null && cartsDiffer()) return setBar('busy', 3, 'Updating the cart.');
  if (readyOn) return setBar('ready', 100, 'Your items are in the cart on ' + readyOn + '. Check it and pay there.');
  if (readyOn === '') return setBar('check', 100, 'The cart checks have finished. Read the notes below before you order.');
  setBar('ready', 100, 'Prices are in. Tick “Add to cart” on the app you want, or choose products in Your final cart.');
}
// With nothing to do the tool stops after a while; a page left open must not go on saying it is ready.
if (CART) setInterval(async () => {
  if (searching || (LIVE && (LIVE.running || LIVE.gone))) return;
  try { await ask('/state'); } catch { LIVE = LIVE || { step: {}, results: {}, promos: {} }; LIVE.gone = true; render(); }
}, 15000);
function render() {
  DATA.forEach((it, i) => { document.getElementById('top' + i).innerHTML = topRow(it, i); });
  const b = document.getElementById('basket');
  if (b) b.innerHTML = basket();
  drawList();
  renderPay();
  foldTitles();
}
// The main result in each drop-down's title.
function foldTitles() {
  const put = (id, text) => { const e = document.getElementById(id + '-sum'); if (e) e.textContent = text; };
  DATA.forEach((it, i) => {
    const low = lowest(i, appNames), other = it.apps.map(entry).filter(e => inStock(e) && !e.exact).length;
    put('item' + i, low ? 'lowest ' + rs(low.p.price) + ' on ' + low.app.name + (other ? ' · ' + other + ' app' + (other > 1 ? 's' : '') + ' not an exact match' : '') : '⚠ no exact match: pick a product');
  });
  const win = document.querySelector('#basket td.win');
  put('basketbox', win ? 'cheapest full basket ' + win.firstChild.textContent + ' on ' + win.closest('table').rows[0].cells[win.cellIndex].textContent.trim() : 'no app has every item');
}
// Only what the cart checks change, so an open product dropdown is left alone while a check runs.
function renderPay() {
  document.getElementById('offers').innerHTML = offersTable();
  drawMix();
  const open = [...document.querySelectorAll('#deals details')].map(d => d.open);
  document.getElementById('deals').innerHTML = dealsBox();
  document.querySelectorAll('#deals details').forEach((d, i) => { d.open = !!open[i]; });
  const rows = mixRows(), on = document.querySelectorAll('#deals .chip.on').length, offers = document.querySelectorAll('#deals .chip:not(.used)').length;
  document.getElementById('mix-sum').textContent = rows.length ? rows.map(r => r.name).join(' + ') + ', ' + (rows.every(r => r.bill) ? '' : 'about ') + r2(rows.reduce((t, r) => t + r.net, 0)) + (rows.some(r => r.noFee) ? ' before delivery fees' : '') : '';
  document.getElementById('offerbox-sum').textContent = offers ? offers + ' for your cards' + (on ? ', ' + on + ' counted above' : '') : '';
  drawBar();
}
// The drop-downs you open or shut stay that way: for every search, and those of one item while this search is open.
const folds = [...document.querySelectorAll('details.fold')];
const foldStore = d => /^item/.test(d.id) ? [sessionStorage, 'qcfold|' + MIX_KEY + '|' + (DATA.length > 1 ? DATA[d.id.slice(4)].query : 'only')] : [localStorage, 'qcfold|' + d.id];
for (const d of folds) {
  const [store, key] = foldStore(d), was = store.getItem(key);
  if (was) d.open = was === 'open';
  d.querySelector('summary').addEventListener('click', () => store.setItem(key, d.open ? 'shut' : 'open')); // before it changes
}
document.addEventListener('click', e => {
  const a = e.target.closest('a[href^="#"]'), d = a && document.getElementById(a.hash.slice(1));
  if (d && d.matches('details')) d.open = true;
});
render();
const resume = s => {
  LIVE = s;
  // another tab, or a saved page: the choices are in what the carts were filled with
  if (s.mix) for (const [name, items] of Object.entries(s.apps)) for (const x of items) {
    const it = DATA.find(d => d.query === x.query), e = it && entryAt(DATA.indexOf(it), name);
    if (it && !MIX[mixId(it)]) MIX[mixId(it)] = { app: name, name: e && e.p.name === x.name && e.exact ? '' : x.name };
  }
  render();
};
if (LIVE_DONE) resume(LIVE_DONE);
// a reload picks up the carts already ticked, and fills them again if the list has changed
else if (CART) ask('/state').then(s => {
  if (s.searching) { searching = s.searching; render(); followSearch(s); } // reloaded in the middle of a search: its cart work comes after it
  if (s.apps) { resume(s); watch(); if (!s.searching) refillCarts(); }
  if (!s.searching && s.searchError) listMsg('⚠ ' + s.searchError); // a retry that found only some of it
}, () => {});
`;

async function setup() {
  console.log(`Opening every app. In each tab set your delivery location to "${LOCATION}" (log in if the app asks).`);
  console.log('Close the browser window when you are done — the location is saved for future searches.');
  const { browser, context } = await launch();
  const [first] = context.pages();
  for (const [i, p] of PLATFORMS.entries()) {
    const page = i === 0 && first ? first : await context.newPage();
    page.goto(p.home).catch(() => {});
  }
  await new Promise(r => browser.on('disconnected', r));
  writeFileSync(SETUP_MARKER, new Date().toISOString());
}

// Several items are separated by commas. Each item once, even if typed twice (otherwise it is searched and totalled twice).
const itemKey = query => query.toLowerCase().replace(/\s+/g, ' ');
const parseList = input => [...new Map(input.split(/[,;\n]+/).map(s => s.trim()).filter(Boolean).map(parseItem)
  .map(it => [itemKey(it.query), it])).values()];

// Searches one item, or several ("amul milk 1 l, haldi 200 g, eggs"), and then stays to fill carts and change the list.
async function search(input, showResults = openInChrome) {
  const list = parseList(input);
  const items = list.map(it => it.query);
  const nameOf = all => all.map(it => it.query + (it.count > 1 ? ` x${it.count}` : '')).join(', ');
  // Open the results page first (it shows "Searching..." and reloads itself until the report is
  // written), so the Instamart tab opened next lands beside it in the same Chrome window.
  const token = randomBytes(16).toString('hex');
  const server = await resultsServer(token);
  const done = items.map(() => 0); // apps finished, per item
  let all = list.map(it => ({ ...it, results: [] }));
  const progress = () => server.show(progressPage(items, all, done, token));
  mkdirSync(RESULTS_DIR, { recursive: true });
  progress();
  showResults(server.url);
  let tick = i => { done[i]++; progress(); };
  const late = await searchItems(all, i => tick(i), null, true);
  tick = () => {}; // the results page is up from here
  const save = () => { saveJson(nameOf(all), all); writeReport(nameOf(all), renderPage(all), false); }; // the copy to keep; the cart totals are added once checked
  const show = () => server.show(renderPage(all, { token, version: server.state.version }));
  save();
  show(); // the open tab picks this up on its next reload
  console.log('\nDone. Tick an app on the results page to fill its cart, or change your list there. This window waits up to 30 minutes for that, and closes when you close the results page.');
  // An app that is slow to answer goes on meanwhile: the page shows it as still searching, and reloads with its results.
  if (late) searchMore({ apps: late.apps, items: late.items, total: late.left, late: true }, async next => { tick = next; await late.done; server.state.version++; save(); show(); });
  server.state.starting = false;
  // The list was changed on the results page: search the items that are new, keep the results of the others.
  server.onList(input => {
    const { state } = server, old = new Map(all.map(it => [itemKey(it.query), it]));
    const next = parseList(input).slice(0, 40).map(it => (old.has(itemKey(it.query)) ? { ...old.get(itemKey(it.query)), count: it.count } : { ...it, results: [] }));
    const fresh = next.filter(it => !it.results.length);
    if (!next.length) return;
    const changed = fresh.length > 0 || next.length !== all.length; // not just a quantity
    const apply = () => { all = next; state.version++; if (changed) save(); show(); };
    if (!fresh.length) return apply();
    searchMore({ items: fresh.map(it => it.query), total: fresh.length * PLATFORMS.length }, async tick => { await searchItems(fresh, tick); apply(); });
  });
  // You asked for these apps again: search them, and keep what they had for an item if nothing comes this time.
  server.onRetry(names => {
    const jobs = new Map(names.map(n => [n, new Set(toRetry(all, n))]));
    const again = all.filter(it => names.some(n => jobs.get(n).has(it))).map(it => ({ query: it.query, results: [], was: it }));
    searchMore({ apps: names, items: again.map(it => it.query), total: names.reduce((n, name) => n + jobs.get(name).size, 0) }, async tick => {
      await searchItems(again, tick, (p, it) => !!jobs.get(p.name)?.has(it.was));
      const none = new Set();
      let found = false;
      for (const { was, results } of again) for (const n of names) if (jobs.get(n).has(was)) {
        const k = PLATFORMS.findIndex(p => p.name === n);
        if (results[k].products.length) found = true; else none.add(n);
        if (results[k].products.length || !was.results[k]?.products.length) was.results[k] = results[k];
      }
      if (none.size) server.state.searchError = `Nothing came back from ${[...none].join(', ')} this time; anything found before is kept. Open its page to check that it loads and that your location is set, then retry.`;
      if (found) { server.state.version++; save(); show(); }
    });
  });
  // Runs a search asked for on the results page, or the rest of a slow app's; the page follows state.searching meanwhile.
  function searchMore(what, run) {
    const { state } = server;
    state.searchError = '';
    state.searching = { ...what, done: 0, waiting: state.running };
    (async () => {
      while (state.running) await new Promise(r => setTimeout(r, 500)); // the cart check uses the same tabs
      state.searching.waiting = false;
      await run(() => { state.searching.done++; });
    })().catch(e => { state.searchError = 'The search stopped: ' + e.message.split('\n')[0]; console.log(state.searchError); })
      .finally(() => { state.searching = null; server.resume(); });
  }
  await server.finished(live => writeReport(nameOf(all), renderPage(all, null, live), false));
}

// Searches these items on every app and puts the results in each item. `tick(i)`: an app has finished item i.
// `need(app, item)`, for a retry: which of them to search. Returns null once every app has finished; or, `early`, 20 seconds
// after all apps but one have: then that app's missing results say it is still searching, and it goes on. What it returns
// then is { apps, items, left, done }: that app, the items it still has to do, how many, and a promise for the end.
async function searchItems(all, tick, need = null, early = false) {
  const bridge = startBridge();
  const apps = PLATFORMS.filter(p => !need || all.some(it => need(p, it)));
  console.log(`Searching ${all.length} item${all.length > 1 ? 's' : ''} on ${need ? apps.map(p => p.name).join(', ') : `${apps.length} apps`}...`);
  // Every app goes through the list at its own pace, in one tab, so a slow app doesn't hold up the others.
  const tool = launch();
  tool.catch(() => {}); // reported below, by the first app that needs it
  let left = apps.length, cut = () => {};
  const tooLate = new Promise(r => { cut = r; });
  const lanes = apps.map(async p => {
    const k = PLATFORMS.indexOf(p), page = p.viaExtension ? await new Promise(r => setTimeout(r, 1500)) // the results page's window opens first
      : await tabFor((await tool).context, p);
    for (const [i, { query }] of all.entries()) {
      if (need && !need(p, all[i])) continue;
      if (p.viaExtension) bridge.expect(query);
      const r = p.viaExtension ? await searchViaExtension(bridge, p, query) : await searchPlatform(page, p, query);
      all[i].results[k] = r; // after the wait: a slow app's list is replaced meanwhile
      tick(i);
    }
    if (--left === 1 && early) setTimeout(() => cut(false), 20000); // only one app still searching: it gets 20 more seconds
  });
  const done = Promise.all(lanes).finally(async () => {
    await tool.then(t => t.browser.close()).catch(() => {}); // detach only: the cart check goes on in the same window and tabs
    bridge.close();
  });
  const allIn = done.then(() => true);
  allIn.catch(() => {}); // once the results are out, an app that fails is reported by whoever waits for `done`
  if (await Promise.race([allIn, tooLate])) return null;
  const slow = new Set(), items = new Set();
  let pending = 0;
  for (const it of all) it.results = PLATFORMS.map((p, k) => {
    if (it.results[k]) return it.results[k];
    slow.add(p.name); items.add(it.query); pending++;
    return { ...p, url: p.search(encodeURIComponent(it.query)), products: [], error: 'Still searching: this app is slow to answer. Its results are added here when they come.', screenshot: null };
  });
  return { apps: [...slow], items: [...items], left: pending, done };
}

// Receives Instamart products from the Chrome extension. Listens on 127.0.0.1 only (this PC), during a search.
// expect(query) sets the item being searched now; the extension only acts on that exact search.
// With `add` ({ name, price }) the extension clicks that product's Add button instead of reading the results;
// with `cart` ('empty' or 'read') it empties Instamart's cart, or sets how many of each item it holds (`want`) and sends
// back the cart's bill and coupons.
const BRIDGE_PORT = 9334;
function startBridge() {
  const onTop = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(import.meta.dirname, 'on-top.ps1'), process.pid],
    { stdio: 'ignore', windowsHide: true });
  let query = '', add = null, cart = null, want = null, deliver = () => {}, job = null, asking = null;
  const waiting = new Set(); // the extension's open questions "anything to open?"
  const bridge = {
    received: null, // the extension's reply: { products }, { added }, { emptied } or { cart, coupons }
    expect(q, a = null, c = null, w = null) { query = q; add = a; cart = c; want = w; bridge.received = new Promise(r => { deliver = r; }); },
    reply: seconds => Promise.race([bridge.received, new Promise(r => setTimeout(() => r(null), seconds * 1000))]), // null: none in time
    // Has the extension open a page without taking you away from your tab: in a small window in the corner (Instamart draws
    // nothing in a tab that is out of view) or, with tab, in a tab behind yours. The results page must be open for that;
    // if the extension doesn't ask within 4 seconds, the page opens as a normal tab.
    open: (url, tab = false) => new Promise(done => {
      job = { url, tab, done };
      const mine = job;
      const [ask] = waiting;
      if (ask) return ask();
      setTimeout(() => { if (job === mine) { job = null; openInChrome(url); done(); } }, 4000);
    }),
    close: () => { for (const ask of [...waiting]) ask(); server.close(); onTop.kill(); },
  };
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url === '/status') return res.end(JSON.stringify({ query, add, cart, want }));
    if (req.method === 'GET' && req.url === '/next') { // answered when there is a page to open, or empty after 20 seconds
      // Only the newest question stays open. The results page reloads every 2 seconds, and Chrome allows 6 open requests to
      // one address: the questions of its earlier copies would leave no room for Instamart's own messages.
      if (asking && !asking.writableEnded) asking.destroy();
      asking = res;
      const ask = () => {
        waiting.delete(ask);
        clearTimeout(timer);
        const { url, tab, done } = job || {};
        job = null;
        res.end(JSON.stringify({ url, tab }));
        done?.();
      };
      const timer = setTimeout(ask, 20000);
      res.on('close', () => { waiting.delete(ask); clearTimeout(timer); });
      return job ? ask() : waiting.add(ask);
    }
    if (req.method === 'POST' && req.url === '/instamart') {
      return void bodyOf(req).then(body => {
        // an answer from an earlier search's tab that was slow is not for this one
        try { const reply = JSON.parse(body); if (reply.query === undefined || reply.query === query) deliver(reply); } catch {}
        res.end('{}');
      });
    }
    res.statusCode = 404;
    res.end('{}');
  }).on('error', e => console.log(`Instamart can't be reached (port ${BRIDGE_PORT}): ${e.message}`)).listen(BRIDGE_PORT, '127.0.0.1');
  return bridge;
}

// Open the search in your own Chrome; the extension reads the page and sends the products back.
async function searchViaExtension(bridge, p, query) {
  const url = p.search(encodeURIComponent(query));
  const result = { ...p, url, products: [], error: null, screenshot: null };
  const attempt = seconds => { bridge.open(url); return bridge.reply(seconds); };
  let products = (await attempt(15))?.products; // it normally answers in about 4 seconds
  if (!products?.length) { // nothing came back: open it again, once
    console.log(`  ${p.name.padEnd(17)} … no results, trying again`);
    bridge.expect(query);
    products = (await attempt(30))?.products;
  }
  if (Array.isArray(products) && products.length) result.products = products.map(x => ({ ...x, eta: deliveryAt(x.eta) }));
  else result.error = products ? 'No products found on Instamart for this search.'
    : 'Instamart data did not arrive. Check the QC Price Search extension is installed in Chrome (see the setup note), or click "open search".';
  console.log(`  ${p.name.padEnd(17)} ${result.error ? '✗ ' + result.error : '✓ ' + result.products.length + ' items (via extension)'} · ${query}`);
  return result;
}

const reportFile = query => join(RESULTS_DIR, query.replace(/[^\w]+/g, '_').slice(0, 60) + '.html');

function writeReport(name, html, open = true) {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const file = reportFile(name);
  writeFileSync(file, html);
  console.log(`\nReport: ${file}`);
  if (open) openInChrome(file);
}

// Rebuild a results page from saved data, without searching again. JSON shape (as each search saves it):
// { "items": [{ "query": "...", "results": { "Blinkit": [products] | "error text", ... } }] }
// or, for one item: { "query": "...", "results": { ... } }
function renderFromJson(path) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  const items = (data.items || [data]).map(({ query, count, results }) => ({
    query, count,
    results: PLATFORMS.filter(p => p.name in results).map(p => {
      const r = results[p.name];
      return { ...p, url: p.search(encodeURIComponent(query)), products: Array.isArray(r) ? r : [], error: Array.isArray(r) ? null : r };
    }),
  }));
  writeReport(items.map(it => it.query).join(', '), renderPage(items));
}

// Saves a search's products (for re-rendering with --render, and for search suggestions).
function saveJson(name, all) {
  const history = loadHistory(); // before this search is saved, so a first run doesn't read it back as an old one
  const items = all.map(({ query, count, results }) => ({
    query, count, results: Object.fromEntries(results.map(r => [r.name, r.error ? r.error : r.products])),
  }));
  writeFileSync(reportFile(name).replace(/\.html$/, '.json'), JSON.stringify({ items }));
  writeFileSync(HISTORY_FILE, JSON.stringify(addPrices(history, items, dayOf(Date.now()))));
}

// Instamart's cart is handled in your own Chrome by the extension: empty it, add each item, read the bill and coupons.
const INSTAMART_CART = 'https://www.swiggy.com/instamart/cart';
async function instamartCart(items, step, had = null) {
  const p = PLATFORMS.find(x => x.name === 'Instamart');
  const bridge = startBridge();
  const visit = async (url, query, add, cart, seconds, want) => {
    bridge.expect(query, add, cart, want);
    bridge.open(url);
    return bridge.reply(seconds);
  };
  try {
    const { added, gone } = cartChange(had, items);
    if (!gone) {
      step('emptying the cart');
      const empty = await visit(INSTAMART_CART, '', null, 'empty', 60);
      if (!empty) return { error: 'the Instamart extension did not answer: open chrome://extensions and press Reload on "QC Price Search"' };
      if (!empty.emptied) return { error: 'could not empty the cart, so its total would be wrong' };
    }
    if (!items) return {}; // only emptying
    for (const [i, it] of added.entries()) {
      step(`adding ${i + 1} of ${added.length}`);
      const reply = await visit(p.search(encodeURIComponent(it.query)), it.query, { name: it.name, price: it.price }, null, 60);
      if (!reply?.added || /^no Add/.test(reply.added)) return { error: `could not add ${it.name}` };
    }
    step('reading delivery fee and offers');
    const want = [...items.map(it => ({ name: it.name, price: it.price, count: it.count || 1 })), ...(gone || []).map(it => ({ name: it.name, price: it.price, count: 0 }))];
    const read = await visit(INSTAMART_CART, '', null, 'read', 60 + 2 * want.reduce((s, it) => s + it.count, 0) + 5 * (gone || []).length, want);
    if (read?.error) return { error: read.error };
    if (read && !read.counted && want.some(it => it.count > 1)) return { error: 'the Instamart extension is an older version: open chrome://extensions and press Reload on "QC Price Search"' };
    if (read?.limit) return { error: read.limit };
    const bill = parseBill(read?.cart || '');
    if (!bill) return { error: 'the cart did not show a bill' };
    const wrong = totalWrong(bill, items);
    if (wrong) return { bill, error: wrong };
    const seen = [];
    return { bill, offers: parseOffers(read.coupons || '', 'Instamart', 'cart', bill.items, seen), seen, stack: false };
  } finally { bridge.close(); }
}

// A Windows notification, so you can do something else during the cart checks.
const notify = (title, text) => spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(import.meta.dirname, 'notify.ps1')],
  { stdio: 'ignore', windowsHide: true, env: { ...process.env, QC_TITLE: title, QC_TEXT: text } }).on('error', () => {});

// The app that is cheapest after fees, offers and cards, going by the carts read so far: { n: its name, net: the cost }.
function cheapestApp({ apps, results, promos }) {
  const wallet = loadWallet(), names = Object.keys(apps).filter(n => results[n]);
  const offers = [...wallet.offers, ...Object.values(results).flatMap(r => r.offers || []), ...Object.values(promos).flat()];
  return names.filter(n => results[n].bill && !results[n].error && results[n].bill.items >= results[n].bill.minOrder)
    .map(n => ({ n, net: payBest(n, results[n].bill.items, results[n].bill.fees, { ...wallet, offers }, results[n].stack).net }))
    .sort((a, b) => apps[b.n].every(i => i.exact) - apps[a.n].every(i => i.exact) || a.net - b.net)[0];
}

// Puts the list in the carts of the apps you ticked (`work.todo`), works out which of them is cheapest after fees, offers
// and cards, and leaves the items only in that app's cart. An app ticked meanwhile starts at once, next to the others; one
// already read keeps its total. `state` is what the results page shows meanwhile; `work.filled` is the apps whose carts
// may hold items, `work.holds` what is in the ones that were filled without a problem: a changed list changes only that.
// `work.fresh` is the apps whose carts must be emptied first all the same.
async function compareCarts(state, work) {
  const { browser, context } = await launch();
  const step = name => text => { state.step[name] = text; };
  const pages = {};
  const pageFor = async n => (pages[n] ??= await tabFor(context, PLATFORMS.find(p => p.name === n)));
  const fill = async (n, items, step) => {
    const had = work.fresh.delete(n) ? null : work.holds[n]; // null: empty the cart first, whatever it should hold
    delete work.holds[n]; // not known until this is done
    work.filled.add(n);
    const r = n === 'Instamart' ? await instamartCart(items, step, had) : await cartFor(await pageFor(n), PLATFORMS.find(p => p.name === n), items, step, had);
    if (r.bill && !r.error) work.holds[n] = items;
    return r;
  };
  for (const n of work.todo) if (n !== 'Instamart') await pageFor(n);
  // the search tabs of apps you didn't tick are done
  if (!state.settled) for (const p of PLATFORMS) if (!p.viaExtension && !pages[p.name]) {
    for (const t of context.pages().filter(t => t.url().startsWith(new URL(p.home).origin))) await t.close().catch(() => {});
  }
  const readApp = async n => {
    const items = state.apps[n];
    if (!items) return;
    const run = () => fill(n, items, step(n));
    let r = await run().catch(run).catch(e => ({ error: e.message.split('\n')[0].slice(0, 120) })); // one retry
    if (/^cart shows/.test(r.error || '') && state.apps[n] === items) r = await run().catch(() => r); // an item was missed or left over: start over once
    if (state.apps[n] !== items) return; // you changed this pick or unticked the app meanwhile
    state.results[n] = r;
    if (r.bill && !r.error) { saveFee(n, r.bill); saveOffers(n, 'cart', r.offers, r.stack); }
    console.log(`  ${n.padEnd(17)} ${r.error ? '✗ ' + r.error : `✓ items ₹${r.bill.items} + fees ₹${r.bill.fees}, ${r.offers.length} offers`}`);
  };
  const readPromos = async n => { // the cashback banners on its home page, once
    const p = PLATFORMS.find(x => x.name === n);
    if (!p.viaExtension && !state.promos[n]) { state.promos[n] = await readBanners(context, p).catch(() => []); saveOffers(n, 'home page', state.promos[n]); }
  };
  const busy = new Map();
  do {
    state.read = !work.todo.size;
    while (work.todo.size || busy.size) {
      for (const n of work.todo) if (!busy.has(n)) { // an app that is still busy with your earlier pick goes again after it
        work.todo.delete(n);
        busy.set(n, Promise.all([readApp(n), readPromos(n)]).finally(() => busy.delete(n)));
      }
      await Promise.race([...busy.values(), new Promise(r => setTimeout(r, 500))]);
    }
    state.read = true; // every total is in: the page names the cheapest while the carts are tidied
    await settle();
  } while (work.todo.size || work.again); // again: you unticked an app, or marked an offer as used, meanwhile
  await browser.close().catch(() => {}); // detach only; the Chrome window stays open for you to pay

  // Leaves the items only in the cheapest app's cart, or each app's share in its own cart if you chose the apps yourself.
  async function settle() {
    work.again = false;
    const { apps, results, mix } = state, best = mix ? null : cheapestApp(state), keeps = mix ? Object.keys(apps) : best ? [best.n] : [];
    const left = [], notes = [];
    for (const keep of keeps) if (!work.filled.has(keep)) { // its items were taken out when another app was cheaper: put them back
      state.moving = keep;
      const r = await fill(keep, apps[keep], () => {}).catch(e => ({ error: e.message }));
      if (r.error) notes.push(`Could not put your items back in ${keep}'s cart: add them there yourself.`);
    }
    await Promise.all([...work.filled].filter(n => !keeps.includes(n)).map(async n => {
      delete work.holds[n];
      const emptied = n === 'Instamart'
        ? /extension did not answer/.test(results[n]?.error || '') || !(await instamartCart(null, () => {}).catch(() => ({ error: 'x' }))).error
        : await pageFor(n).then(p => emptyCart(p, n)).catch(() => false);
      if (emptied) work.filled.delete(n); else left.push(n);
      if (pages[n]) { await pages[n].close().catch(() => {}); delete pages[n]; }
    }));
    if (mix) for (const n of keeps) {
      const r = results[n], min = r?.bill?.minOrder || 0;
      if (r?.error) notes.push(`${n}: ${r.error}. Check that cart yourself.`);
      else if (r?.bill && r.bill.items < min) notes.push(`${n} takes orders from ₹${min}, and your cart there is ₹${r.bill.items}.`);
    }
    for (const keep of keeps) if (keep === 'Instamart') { const bridge = startBridge(); await bridge.open(INSTAMART_CART, true); bridge.close(); }
    else await pageFor(keep).then(p => showCart(p, keep)).catch(() => {});
    if (left.length) notes.push(`Could not take the items back out of: ${left.join(', ')}. Please empty ${left.length > 1 ? 'those carts' : 'that cart'} yourself.`);
    state.moving = null;
    state.keep = best?.n || null;
    state.keepNote = notes.join(' ');
    state.settled = true;
    if (!work.again && Object.keys(apps).length) notify(keeps.length && !notes.length ? `✅ Ready to order on ${keeps.join(' + ')}` : 'The cart checks are finished', keeps.length && !notes.length
      ? `${best ? `Effectively ₹${Math.round(best.net * 100) / 100}. ` : ''}Your items are in the cart: check it and pay there.` : 'Read the notes on the results page before you order.');
    console.log(keeps.length ? `\n${mix ? 'Your choice' : 'Cheapest'}: ${keeps.join(', ')}. Your items are in the cart there.` : '\nNo app holds your items.', state.keepNote);
  }
}

// Serves the results page, and does its cart work until 30 minutes after the last one: /compare fills the carts of the apps it
// sent (the ones you ticked; no items = unticked), /list changes the shopping list, /retry searches an app again, /state reports on both. Local only (127.0.0.1), and only for the page that carries this search's token. The page comes from
// here and not from its file because Chrome stops pages opened from files from talking to programs on this PC.
const CART_PORT = 9336;
async function resultsServer(token) {
  const url = `http://127.0.0.1:${CART_PORT}/`;
  let html = '', onDone = () => {}, changeList = null, retry = null, restart = () => {};
  // starting: the first search of the list is not done yet
  const state = { running: false, searching: null, starting: true, version: 1, apps: null, step: {}, results: {}, promos: {} }, work = { todo: new Set(), filled: new Set(), holds: {}, fresh: new Set() };
  const check = () => {
    if (!state.running && !state.searching) { // a search of new items uses the same tabs: resume() goes on after it
      state.running = true;
      console.log(`\nChecking carts: ${[...work.todo].join(', ') || 'no new ones'}...`);
      compareCarts(state, work).catch(e => { work.todo.clear(); work.again = false; state.moving = null; state.keepNote = 'The cart check stopped: ' + e.message.split('\n')[0]; console.log(state.keepNote); })
        .finally(() => { state.running = false; onDone(state); if (work.todo.size || work.again) check(); }); // ticked or unticked in its last moment
    }
  };
  const server = createServer((req, res) => {
    res.setHeader('Connection', 'close');
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers.host !== `127.0.0.1:${CART_PORT}`) { res.statusCode = 403; return res.end(); }
    if (req.method === 'GET' && req.url === '/') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end(html); }
    // A new search asks this one to step aside. Only the tool sends that header: a web page would have to ask first, and can't.
    if (req.method === 'POST' && req.url === '/quit') {
      if (req.headers['x-qc-quit'] !== '1') res.statusCode = 403; else if (state.running || state.searching || state.starting) res.statusCode = 409; else server.close();
      return res.end();
    }
    if (req.method !== 'POST' || !['/compare', '/state', '/used', '/list', '/retry', '/open', '/here', '/gone'].includes(req.url)) { res.statusCode = 404; return res.end(); }
    jsonOf(req).then(job => {
      if (job.token !== token) { res.statusCode = 403; return res.end(); }
      if (req.url === '/here' || req.url === '/gone') { seen(req.url.slice(1), String(job.page)); return res.end(); }
      if (req.url === '/open') { // you clicked a product: show it where you are signed in
        if (!signedInHere(job.url)) { res.statusCode = 400; return res.end(); }
        return void openSignedIn(job.url).catch(e => { console.log('Could not open the link: ' + e.message.split('\n')[0]); res.statusCode = 500; }).finally(() => res.end('{}'));
      }
      if (req.url === '/compare') {
        state.apps ??= {};
        // job.mix: the apps you chose for each item, all of them, and each keeps its own. Going to or from that replaces what was ticked.
        const before = job.mix || state.mix ? Object.fromEntries(Object.keys(state.apps).map(n => [n, []])) : {};
        if (!!job.mix !== !!state.mix && state.running) work.again = true;
        state.mix = !!job.mix;
        for (const [n, items] of Object.entries({ ...before, ...job.apps })) {
          if (!PLATFORMS.some(p => p.name === n) || !Array.isArray(items)) continue;
          const same = !job.empty && state.results[n] && !state.results[n].error && cartOf(items) === cartOf(state.apps[n]);
          if (items.length) state.apps[n] = items; else delete state.apps[n];
          if (job.empty && items.length) work.fresh.add(n);
          if (same) continue; // already read with these products; a cart that failed is tried again
          delete state.results[n];
          state.step[n] = 'waiting';
          if (items.length) work.todo.add(n); else { work.todo.delete(n); if (state.running) work.again = true; }
        }
        check();
      }
      if (req.url === '/list') {
        if (!changeList || state.searching || typeof job.list !== 'string') { res.statusCode = 409; return res.end(); }
        changeList(job.list.slice(0, 4000));
        restart();
      }
      if (req.url === '/retry') {
        const names = PLATFORMS.map(p => p.name).filter(n => Array.isArray(job.apps) && job.apps.includes(n));
        if (!retry || state.searching || !names.length) { res.statusCode = 409; return res.end(); }
        retry(names);
        restart();
      }
      if (req.url === '/used' && typeof job.key === 'string' && job.key.length < 200) { // you marked an offer as used, or undid it
        const wallet = loadWallet(), used = { ...wallet.used };
        if (job.used) used[job.key] = dayOf(Date.now()); else for (const k of usedKeys(job.key)) delete used[k];
        saveWallet({ ...wallet, used });
        // the cheapest app may be another one now: then the items move to its cart
        if (state.running) work.again = true; else if (state.settled && !state.mix && (cheapestApp(state)?.n || null) !== state.keep) check();
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(state));
    });
  });
  // The results page was closed: so is the tool, and its PowerShell window with it. Its Chrome too, unless one of its carts
  // holds your items: you pay there. (A search from your phone has no such page on this PC: its page is on the phone.)
  const seen = watchPages(async () => {
    console.log('\nThe results page was closed, so the tool stops.');
    if (![...work.filled].some(n => n !== 'Instamart')) await closeTool().catch(() => {});
    process.exit(0);
  });
  const closed = new Promise(r => server.on('close', r));
  for (let i = 0; ; i++) { // an earlier search's server steps aside, unless it is still searching or checking carts
    await fetch(url + 'quit', { method: 'POST', headers: { 'X-QC-Quit': '1' } }).catch(() => {});
    const ok = await new Promise(r => { // a try that failed takes its listeners with it, or they pile up while this waits
      const no = () => { server.off('listening', yes); r(false); }, yes = () => { server.off('error', no); r(true); };
      server.once('error', no).once('listening', yes).listen(CART_PORT, '127.0.0.1');
    });
    if (ok) break;
    if (i > 450) throw new Error('Another search is still running. Wait for it to finish, then search again.');
    if (!i) console.log('Waiting for the previous search to finish...');
    await new Promise(r => setTimeout(r, 2000));
  }
  return { url, state, show: h => { html = h; }, onList: f => { changeList = f; }, onRetry: f => { retry = f; }, resume: () => { restart(); if (work.todo.size || work.again) check(); }, finished: save => {
    let timer;
    const wait = () => { clearTimeout(timer); timer = setTimeout(() => (state.running || state.searching ? wait() : server.close()), 30 * 60 * 1000); timer.unref(); };
    onDone = live => { save(live); wait(); };
    restart = wait;
    wait();
    return closed;
  } };
}

// Suggestions for the search page: your past searches, and every product found in past searches
// (from the saved results/*.json), with the apps it was seen on.
function catalog() {
  const queries = new Map(), products = new Map();
  let files = [];
  try { // oldest first, so the newest searches end up last ("Recent")
    files = readdirSync(RESULTS_DIR).filter(f => f.endsWith('.json'))
      .sort((a, b) => statSync(join(RESULTS_DIR, a)).mtimeMs - statSync(join(RESULTS_DIR, b)).mtimeMs);
  } catch {}
  for (const f of files) {
    let data;
    try { data = JSON.parse(readFileSync(join(RESULTS_DIR, f), 'utf8')); } catch { continue; }
    for (const { query, results } of data.items || [data]) {
      if (query) { queries.delete(query.toLowerCase().trim()); queries.set(query.toLowerCase().trim(), query.trim()); }
      for (const [app, list] of Object.entries(results || {})) {
        if (!Array.isArray(list)) continue;
        for (const p of list) {
          // A shorter search text: drop "(Tetra Pack)" and "| Pouch" parts, and commas (they separate items); add the size if the name has none.
          let text = p.name.split('|')[0].replace(/\([^)]*\)|[,;]/g, ' ').replace(/\s+/g, ' ').trim();
          if (p.qty && !/\d/.test(text)) text += ' ' + p.qty.replace(/\([^)]*\)|[,;]/g, '').replace(/^1 (pc|pack|unit)s?\s*/i, '').trim();
          const key = text.toLowerCase();
          const e = products.get(key) || { text, apps: [], price: p.price };
          if (!e.apps.includes(app)) e.apps.push(app);
          e.price = Math.min(e.price, p.price);
          products.set(key, e);
        }
      }
    }
  }
  return { queries: [...queries.values()], products: [...products.values()] };
}

// The search page: type items (commas between them), pick from suggestions, press Search.
// Served on 127.0.0.1 only; a random token stops other web pages from starting searches.
const UI_PORT = 9335;
const searchPage = token => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Quick Commerce Search</title><style>${BAR_CSS}  #bar{margin:-48px -24px 32px}
  body{font-family:system-ui,sans-serif;background:#f5f5f7;color:#1d1d1f;margin:0;padding:48px 24px}
  .box{max-width:760px;margin:auto} h1{margin:0 0 6px} .sub{color:#666;margin-bottom:20px}
  .field{position:relative} input{width:100%;box-sizing:border-box;font-size:18px;padding:14px 16px;border:2px solid #f0c330;border-radius:12px;outline:none}
  button{margin-top:12px;font-size:16px;font-weight:600;padding:12px 28px;border:0;border-radius:10px;background:#1a7f37;color:#fff;cursor:pointer}
  #list{position:absolute;left:0;right:0;top:100%;margin-top:4px;background:#fff;border-radius:12px;box-shadow:0 8px 24px #0002;overflow:hidden;z-index:2}
  #list div{padding:9px 14px;cursor:pointer;display:flex;justify-content:space-between;gap:12px;font-size:15px}
  #list div.on,#list div:hover{background:#fff7d6} #list small{color:#888;white-space:nowrap}
  .tag{font-size:11px;color:#7a5a00;background:#fff1d6;border-radius:6px;padding:1px 6px;margin-right:6px}
  .help{color:#777;font-size:13px;margin-top:14px;line-height:1.5} .recent span{display:inline-block;background:#fff;border:1px solid #ddd;border-radius:16px;padding:4px 10px;margin:4px 4px 0 0;cursor:pointer;font-size:13px}
  #msg{margin-top:16px;font-size:16px} #picked div{display:inline-flex;align-items:center;gap:6px;background:#fff;border:1px solid #ddd;border-radius:16px;padding:3px 5px 3px 12px;margin:0 6px 8px 0;font-size:14px}
  #picked button{margin:0;padding:0;width:26px;height:26px;border-radius:13px;font-size:16px;line-height:1;background:#eee;color:#1d1d1f} #picked b{min-width:16px;text-align:center}
  details.wallet{margin-top:28px;background:#fff;border-radius:12px;padding:14px 18px;box-shadow:0 1px 4px #0001}
  details.wallet summary{font-weight:700;font-size:16px;cursor:pointer}
  .wallet table{border-collapse:collapse;width:100%;margin:10px 0 4px;font-size:13px} .wallet th{text-align:left;color:#666;font-weight:600;padding:4px}
  .wallet td{padding:3px 4px} .wallet td input,.wallet td select{width:100%;box-sizing:border-box;font-size:13px;padding:5px 6px;border:1px solid #ccc;border-radius:6px}
  .wallet .num{width:64px} .wallet .x{background:none;color:#b00;border:0;font-size:16px;cursor:pointer;padding:0 6px;margin:0}
  .wallet .small{font-size:13px;padding:6px 12px;margin:6px 8px 0 0;background:#555} .wallet .from{color:#888;font-size:11px}
</style></head><body>${barHtml('ready', 100, 'Type what you need and press Search.')}<div class="box">
<h1>Quick Commerce Search</h1><div class="sub">${esc(LOCATION)} · ${PLATFORMS.length} apps</div>
<div id="picked"></div>
<div class="field"><input id="q" placeholder="e.g. amul taaza milk 1 l, haldi 200 gm, eggs" autocomplete="off" autofocus><div id="list"></div></div>
<button id="go">Search</button><div id="msg"></div>
<p class="help">Separate several items with commas. For more than one of something press + above the box, or type x3 after it; − takes one off, and the last one removes the item. Suggestions come from products found in your past searches; ↑ ↓ to move, Enter or click to pick.</p>
<div class="recent" id="recent"></div>
<details class="wallet" id="wallet"><summary>💳 My cards & offers</summary>
<p class="help" style="margin-top:6px">Results show the price on each app after the best offer and card. Card % is the card's own cashback/rewards; "extra on" is a higher rate on one app.</p>
<table id="cards"></table><button class="small" onclick="addCard()">+ Card</button>
<p class="help">Offers: coupons (leave bank blank) and bank offers. Min cart = the offer only applies at or above that cart value. You only need to add offers the tool can't see: each search reads the apps' own coupons, card offers and cashback banners by itself.</p>
<table id="offers"></table><button class="small" onclick="addOffer()">+ Offer</button>
<div><button onclick="saveWallet()">Save cards & offers</button> <span id="wmsg"></span></div></details>
</div>
<script>
${BAR_JS}
const CAT = ${JSON.stringify(catalog()).replace(/</g, '\\u003c')}, TOKEN = '${token}';
let W = ${JSON.stringify(loadWallet()).replace(/</g, '\\u003c')};
const APPS = ${JSON.stringify(PLATFORMS.map(p => p.name))};
const opt = (list, v) => list.map(a => '<option' + (a === v ? ' selected' : '') + '>' + a + '</option>').join('');
const inp = (path, v, cls, type) => '<input class="' + (cls || '') + '" type="' + (type || 'text') + '" value="' + String(v ?? '').replace(/"/g, '&quot;') + '" oninput="setW(\\'' + path + '\\', this.value)">';
function setW(path, v) { const k = path.split('.'); let o = W; while (k.length > 1) { const key = k.shift(); o = o[key] ??= {}; } o[k[0]] = v; }
function drawWallet() {
  document.getElementById('cards').innerHTML = '<tr><th>Card</th><th>Type</th><th>Cashback %</th><th>Extra on app</th><th>%</th><th>Note</th><th></th></tr>'
    + W.cards.map((c, i) => '<tr><td>' + inp('cards.' + i + '.name', c.name) + '</td><td><select onchange="setW(\\'cards.' + i + '.type\\', this.value)">' + opt(['credit', 'debit'], c.type || 'credit') + '</select></td><td>' + inp('cards.' + i + '.rate', c.rate, 'num', 'number')
      + '</td><td><select onchange="setW(\\'cards.' + i + '.special.app\\', this.value)"><option value="">—</option>' + opt(APPS, c.special?.app) + '</select></td><td>'
      + inp('cards.' + i + '.special.rate', c.special?.rate ?? '', 'num', 'number') + '</td><td>' + inp('cards.' + i + '.note', c.note) + '</td><td><button class="x" onclick="W.cards.splice(' + i + ',1);drawWallet()">✕</button></td></tr>').join('');
  document.getElementById('offers').innerHTML = W.offers.length ? '<tr><th>App</th><th>Bank (blank = coupon)</th><th>Type</th><th>Value</th><th>Min cart ₹</th><th>Max off ₹</th><th></th></tr>'
    + W.offers.map((o, i) => '<tr><td><select onchange="setW(\\'offers.' + i + '.app\\', this.value)">' + opt(['Any', ...APPS], o.app) + '</select></td><td>' + inp('offers.' + i + '.bank', o.bank)
      + (o.text ? '<div class="from">' + esc(o.from + ': ' + o.text) + '</div>' : '') + '</td><td><select onchange="setW(\\'offers.' + i + '.kind\\', this.value)"><option value="pct"' + (o.kind === 'pct' ? ' selected' : '') + '>% off</option><option value="flat"' + (o.kind === 'flat' ? ' selected' : '') + '>₹ off</option></select></td><td>'
      + inp('offers.' + i + '.value', o.value, 'num', 'number') + '</td><td>' + inp('offers.' + i + '.min', o.min, 'num', 'number') + '</td><td>' + inp('offers.' + i + '.max', o.max, 'num', 'number')
      + '</td><td><button class="x" onclick="W.offers.splice(' + i + ',1);drawWallet()">✕</button></td></tr>').join('') : '';
}
function addCard() { W.cards.push({ name: '', type: 'credit', rate: 1, special: null, note: '' }); drawWallet(); }
function addOffer() { W.offers.push({ app: 'Any', bank: '', kind: 'pct', value: 10, min: 0, max: 0, text: '', from: 'you' }); drawWallet(); }
async function saveWallet() {
  const r = await fetch('/wallet', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: TOKEN, wallet: W }) }).catch(() => null);
  if (r && r.ok) { W = await r.json(); drawWallet(); }
  document.getElementById('wmsg').textContent = r && r.ok ? 'Saved ✓' : 'Could not save: close this tab and click the desktop icon again.';
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
drawWallet();
const q = document.getElementById('q'), list = document.getElementById('list');
let shown = [], on = -1;
const parts = () => q.value.split(',');
// "milk x3" -> ["milk", 3]. Same rule as the tool's own.
const split = t => { const m = t.trim().match(/^(.*\\S)\\s+[x×]\\s*(\\d{1,2})$/i); return m && +m[2] >= 1 && +m[2] <= 20 ? [m[1], +m[2]] : [t.trim(), 1]; };
// Each item in the box, with − and + for how many you want. The text in the box stays the list that is searched.
const picked = document.getElementById('picked');
function drawPicked() {
  picked.innerHTML = parts().map((t, i) => { const [name, n] = split(t); return name ? '<div>' + esc(name) + ' <button data-i="' + i + '" data-by="-1" title="' + (n > 1 ? 'One less' : 'Remove') + '" aria-label="' + (n > 1 ? 'One less' : 'Remove') + '">−</button><b>' + n + '</b><button data-i="' + i + '" data-by="1" aria-label="One more">+</button></div>' : ''; }).join('');
}
picked.addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  const all = parts(), [name, n] = split(all[b.dataset.i]), now = Math.min(20, n + +b.dataset.by);
  if (!now) { // the last one: off the list
    all.splice(b.dataset.i, 1);
    const left = all.map(t => t.trim()).filter(Boolean);
    q.value = left.length ? left.join(', ') + ', ' : '';
    list.innerHTML = ''; shown = []; on = -1;
    drawPicked(); q.focus();
    return;
  }
  all[b.dataset.i] = (+b.dataset.i ? ' ' : '') + name + (now > 1 ? ' x' + now : '');
  q.value = all.join(','); drawPicked();
});
function suggest() {
  const cur = split(parts().pop())[0].toLowerCase(), words = cur.split(/\\s+/).filter(w => w.length > 1);
  if (!words.length) { list.innerHTML = ''; shown = []; return; }
  const hit = t => words.every(w => t.toLowerCase().includes(w));
  shown = [...CAT.queries.filter(hit).map(t => ({ text: t, past: true })),
    ...CAT.products.filter(p => hit(p.text)).sort((a, b) => a.text.length - b.text.length)].slice(0, 8);
  on = -1; draw();
}
function draw() {
  list.innerHTML = shown.map((s, i) => '<div class="' + (i === on ? 'on' : '') + '" data-i="' + i + '"><span>'
    + (s.past ? '<span class="tag">past search</span>' : '') + esc(s.text) + '</span>'
    + (s.past ? '' : '<small>from ₹' + s.price + ' · ' + esc(s.apps.join(', ')) + '</small>') + '</div>').join('');
}
// Adds an item after the ones already in the box (once each).
function add(before, text) {
  const items = before.map(t => t.trim()).filter(Boolean);
  if (!items.some(t => split(t)[0].toLowerCase() === split(text)[0].toLowerCase())) items.push(text);
  q.value = items.join(', ') + ', '; drawPicked(); list.innerHTML = ''; shown = []; on = -1; q.focus();
}
const take = i => { const n = split(parts().pop())[1]; add(parts().slice(0, -1), shown[i].text + (n > 1 ? ' x' + n : '')); }; // replaces what you were typing
q.addEventListener('input', () => { suggest(); drawPicked(); });
q.addEventListener('keydown', e => {
  if (e.key === 'ArrowDown' && shown.length) { on = (on + 1) % shown.length; draw(); e.preventDefault(); }
  else if (e.key === 'ArrowUp' && shown.length) { on = (on - 1 + shown.length) % shown.length; draw(); e.preventDefault(); }
  else if (e.key === 'Enter') { e.preventDefault(); on >= 0 ? take(on) : go(); }
  else if (e.key === 'Escape') { list.innerHTML = ''; shown = []; }
});
list.addEventListener('mousedown', e => { const d = e.target.closest('[data-i]'); if (d) { e.preventDefault(); take(+d.dataset.i); } });
document.getElementById('recent').innerHTML = CAT.queries.length ? 'Recent: ' + CAT.queries.slice(-12).reverse()
  .map(t => '<span>' + esc(t) + '</span>').join('') : '';
document.getElementById('recent').addEventListener('click', e => { if (e.target.tagName === 'SPAN') add(parts(), e.target.textContent); });
document.getElementById('go').onclick = () => go();
async function go() {
  const query = q.value.split(',').map(s => s.trim()).filter(Boolean).join(', ');
  if (!query) return;
  document.getElementById('go').disabled = true;
  started = true;
  setBar('busy', 1, 'Starting the search.');
  const r = await fetch('/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: TOKEN, query }) }).catch(() => null);
  if (r && r.ok) location.replace((await r.json()).url); // the results take this tab's place
  else { document.getElementById('msg').textContent = 'Could not start the search. Close this tab and click the desktop icon again.'; setBar('stopped', 0, 'The tool has stopped. Click the desktop icon again.'); }
}
// The tool stops 20 minutes after this page was last used: then it must not go on saying it is ready.
let started = false, used = false;
for (const e of ['keydown', 'click', 'input']) document.addEventListener(e, () => { used = true; });
setInterval(() => { if (!started) fetch(used ? '/alive?used' : '/alive').catch(() => { if (!started) setBar('stopped', 0, 'The tool has stopped. Click the desktop icon again.'); }); used = false; }, 15000);
</script>${TRACK_JS(token)}</body></html>`;
async function ui() {
  const token = randomBytes(16).toString('hex');
  const html = searchPage(token);

  const job = await new Promise(resolve => {
    let chosen = false;
    // The page was closed without a search: so is the tool, and its PowerShell window with it. Its Chrome too, unless an
    // earlier search still uses it, or you are paying there.
    const seen = watchPages(async () => {
      if (chosen) return; // the page went on to the results
      server.close();
      const busy = await fetch(`http://127.0.0.1:${CART_PORT}/`, { method: 'POST' }).then(() => true, () => false);
      if (!busy) await closeTool().catch(() => {});
      resolve(null);
    });
    const server = createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.end(html);
      }
      if (req.method === 'POST' && (req.url === '/here' || req.url === '/gone')) {
        return void jsonOf(req).then(data => { if (data.token === token) seen(req.url.slice(1), String(data.page)); res.end(); });
      }
      if (req.method === 'POST' && req.url === '/search') {
        return void jsonOf(req).then(data => {
          if (data.token !== token || !String(data.query || '').trim()) { res.statusCode = 403; return res.end(); }
          chosen = true;
          server.close();
          resolve({ query: String(data.query), show: url => res.end(JSON.stringify({ url })) }); // answered once the results page is up
        });
      }
      if (req.method === 'POST' && req.url === '/wallet') { // save your cards & offers
        return void jsonOf(req).then(data => {
          if (data.token !== token) { res.statusCode = 403; return res.end(); }
          wait();
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(storeWallet(data.wallet)));
        });
      }
      if (req.url === '/alive?used') wait(); // the page was used in the last 15 seconds
      res.statusCode = req.url.split('?')[0] === '/alive' ? 204 : 404;
      res.end();
    }).listen(UI_PORT, '127.0.0.1', () => openInChrome(`http://127.0.0.1:${UI_PORT}/`));
    // gives up 20 minutes after the page was last used
    let idle;
    const wait = () => { clearTimeout(idle); idle = setTimeout(() => { server.close(); resolve(null); }, 20 * 60 * 1000); idle.unref(); };
    wait();
  });
  if (job) await search(job.query, job.show);
}

// ---- Your phone, through Tailscale. A helper started at sign-in (QC-Phone.ps1) serves the search page and the results on
// 127.0.0.1:${PHONE_PORT} only; "tailscale serve" passes that on to your own devices, over HTTPS. Nothing is open to the
// internet, and a PIN guards it as well. Searches run on this PC as usual; only the pages are shown on the phone.
const PHONE_PORT = 9337, PHONE_FILE = resolve(import.meta.dirname, 'phone.json'), PHONE_LOG = resolve(import.meta.dirname, 'phone-search.log');
const pinHash = (pin, salt) => scryptSync(String(pin), salt, 32).toString('hex');
const sessionHash = c => createHash('sha256').update(c).digest('hex');
// From Phone-Setup.ps1: the PIN comes in on stdin, so it is never on a command line. A new PIN signs out every phone.
async function setPin() {
  let pin = '';
  for await (const c of process.stdin) pin += c;
  pin = pin.trim();
  if (!/^\d{4,8}$/.test(pin)) { console.log('The PIN must be 4 to 8 digits.'); process.exit(2); }
  const salt = randomBytes(16).toString('hex');
  writeFileSync(PHONE_FILE, JSON.stringify({ salt, pin: pinHash(pin, salt), sessions: [] }));
  console.log('PIN saved.');
}
// What the phone gets on top of the PC's pages: a page that fits its screen, links that open there, and a way back to search.
const PHONE_HEAD = `<meta name="viewport" content="width=device-width, initial-scale=1"><script>var PHONE = true;</script><style>
  .phone-new{position:fixed;right:14px;bottom:14px;z-index:30;background:#1a7f37;color:#fff;font:600 15px system-ui,sans-serif;padding:11px 16px;border-radius:24px;text-decoration:none;box-shadow:0 4px 14px #0004}
  @media (max-width:700px){
    body{padding:10px !important;font-size:15px} h1{font-size:22px} .sub{display:block !important;margin:2px 0 10px !important;font-size:12px}
    #bar{margin:-10px -10px 12px !important} .top{padding:10px 12px !important} .fold{padding:0 12px !important} .sum{display:block;margin:0 0 2px}
    #list{grid-template-columns:1fr !important} #addform{gap:6px} #addform input{min-width:0}
    .offers .basket tr:first-child:has(th){display:none}
    .offers .basket tr:has(>td.tick){display:grid;grid-template-columns:30px 1fr 1fr auto;align-items:baseline;padding:8px 0;border-bottom:1px solid #eee}
    .offers .basket tr:has(>td.tick)>td{border:0 !important;padding:1px 4px !important;text-align:left !important;white-space:normal !important}
    .offers .basket td.tick{grid-area:1/1;align-self:center} .offers .basket td.tick+td{grid-area:1/2/2/4;font-size:16px} .offers .basket td.tick+td .dot{display:inline-block !important}
    .offers .basket tr:has(>td.tick)>td:nth-child(9){grid-area:1/4;font-size:17px;text-align:right !important;border-radius:8px}
    .offers .basket tr:has(>td.tick)>td:is(:nth-child(4),:nth-child(5),:nth-child(6),:nth-child(8)){font-size:12px;color:#555}
    .offers .basket tr:has(>td.tick)>td:nth-child(4){grid-area:2/2} .offers .basket tr:has(>td.tick)>td:nth-child(8){grid-area:2/3/3/5}
    .offers .basket tr:has(>td.tick)>td:nth-child(5){grid-area:3/2/4/5} .offers .basket tr:has(>td.tick)>td:nth-child(6){grid-area:4/2/5/5}
    .offers .basket tr:has(>td.tick)>td:nth-child(4)::before{content:'Fees '} .offers .basket tr:has(>td.tick)>td:nth-child(5)::before{content:'Discount '}
    .offers .basket tr:has(>td.tick)>td:nth-child(6)::before{content:'Pay with '} .offers .basket tr:has(>td.tick)>td:nth-child(8)::before{content:'Cashback '}
    .offers .basket tr:has(>td.tick)>td:is(:nth-child(3),:nth-child(7)){display:none}
    .offers .basket td small,.offers .basket td .na2{display:inline}
    .parts{grid-template-columns:1fr !important} .items{grid-template-columns:1fr !important}
    #mixpick tr:first-child:has(th){display:none} #mixpick tr:has(td){display:grid;grid-template-columns:1fr auto;padding:6px 0;border-bottom:1px solid #eee}
    #mixpick td{border:0 !important;padding:2px 4px !important} #mixpick td:nth-child(2){grid-area:2/1/3/3} #mixpick select{width:100%;max-width:none}
    #mixpay .basket{font-size:12px} #mixpay .basket :is(th,td):is(:nth-child(4),:nth-child(5),:nth-child(6)){display:none} #mixpay .basket :is(th,td){padding:5px 4px !important}
    .apps{grid-auto-flow:row !important} .wallet table{font-size:12px}
  }</style>`;
const forPhone = h => h.replace('<head>', '<head>' + PHONE_HEAD);
const pinPage = msg => forPhone(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Quick Commerce Search</title><style>
  body{font-family:system-ui,sans-serif;background:#f5f5f7;margin:0;padding:40px 20px;text-align:center} form{max-width:320px;margin:auto;background:#fff;border-radius:14px;padding:24px;box-shadow:0 2px 10px #0001}
  input{font-size:24px;letter-spacing:6px;text-align:center;width:100%;box-sizing:border-box;padding:10px;border:2px solid #f0c330;border-radius:10px}
  button{margin-top:14px;width:100%;font-size:17px;font-weight:600;padding:12px;border:0;border-radius:10px;background:#1a7f37;color:#fff} p{color:#a00}</style></head>
  <body><form method="post" action="/pin"><h2>🛒 Quick Commerce Search</h2><input name="pin" type="password" inputmode="numeric" autocomplete="current-password" placeholder="PIN" autofocus>
  <button>Open</button><p>${esc(msg)}</p></form></body></html>`);
async function phone() {
  const conf = () => readJson(PHONE_FILE, null);
  if (!conf()) { console.log('No PIN yet: run Phone-Setup.ps1 first.'); process.exit(2); }
  const token = randomBytes(16).toString('hex'), RESULTS = `http://127.0.0.1:${CART_PORT}`;
  let child = null, wrong = 0, lockedUntil = 0;
  const signedIn = req => { const c = (String(req.headers.cookie || '').match(/(?:^|;\s*)qcp=([a-f0-9]{64})(?:;|$)/) || [])[1]; return !!c && conf().sessions.includes(sessionHash(c)); };
  const send = (res, code, text = '', type = 'text/html; charset=utf-8') => { res.statusCode = code; res.setHeader('Content-Type', type); res.end(text); };
  const results = (path, init) => fetch(RESULTS + path, { ...init, headers: { host: `127.0.0.1:${CART_PORT}` } }); // it answers only to this PC
  // Starts a search here, without opening its page on the PC. Answers once the results page is up.
  const start = query => new Promise(done => {
    const p = spawn(process.execPath, [process.argv[1], '--phone-search', query], { cwd: import.meta.dirname, windowsHide: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child = p;
    const log = t => { try { writeFileSync(PHONE_LOG, t, { flag: 'a' }); } catch {} };
    log(`\n=== ${new Date().toLocaleString()} ${query}\n`);
    let up = false;
    p.stdout.on('data', c => { const t = String(c); log(t); if (!up && t.includes('PHONE-RESULTS')) { up = true; done(true); } });
    p.stderr.on('data', c => log(String(c)));
    p.on('exit', () => { if (child === p) child = null; if (!up) done(false); });
  });
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Frame-Options', 'DENY');
    const path = req.url.split('?')[0];
    if (req.method === 'POST' && path === '/pin') {
      if (Date.now() < lockedUntil) return send(res, 429, pinPage('Too many wrong PINs. Try again in 10 minutes.'));
      const pin = new URLSearchParams(await bodyOf(req)).get('pin') || '', x = conf();
      if (pinHash(pin, x.salt) !== x.pin) {
        if (++wrong >= 5) { wrong = 0; lockedUntil = Date.now() + 10 * 60 * 1000; }
        return send(res, 403, pinPage('Wrong PIN.'));
      }
      wrong = 0;
      const c = randomBytes(32).toString('hex');
      writeFileSync(PHONE_FILE, JSON.stringify({ ...x, sessions: [...x.sessions, sessionHash(c)].slice(-20) }));
      res.setHeader('Set-Cookie', `qcp=${c}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${180 * 24 * 3600}`); // stays signed in for 6 months
      res.statusCode = 303; res.setHeader('Location', '/');
      return res.end();
    }
    if (!signedIn(req)) return req.method === 'GET' ? send(res, 200, pinPage('')) : send(res, 401);
    if (req.method === 'GET' && path === '/alive') return send(res, 204);
    if (req.method === 'GET' && path === '/') {
      const live = await results('/', {}).then(r => r.ok, () => false);
      return send(res, 200, forPhone(searchPage(token)
        .replace('<div id="picked">', (live ? '<p style="margin:0 0 14px"><a href="/results" style="font-weight:600">Back to your latest results →</a></p>' : '') + '<div id="picked">')
        .replaceAll('Close this tab and click the desktop icon again', 'Reload this page and try again')
        .replaceAll('Click the desktop icon again.', 'The helper on your PC may have stopped: restart the PC or run QC-Phone.ps1 there.')));
    }
    if (req.method === 'GET' && path === '/results') {
      const html = await results('/', {}).then(r => (r.ok ? r.text() : ''), () => '');
      if (!html) return send(res, 200, forPhone(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Quick Commerce Search</title></head><body style="font-family:system-ui,sans-serif;padding:30px">
        <p>No search is open: they close 30 minutes after the last change.</p><p><a href="/">🔍 Start a new search</a></p></body></html>`));
      return send(res, 200, forPhone(html).replace('</body>', '<a class="phone-new" href="/">🔍 New search</a></body>'));
    }
    if (req.method !== 'POST') return send(res, 404);
    const body = await bodyOf(req);
    let data = {};
    try { data = JSON.parse(body); } catch {}
    if (path === '/search') {
      if (data.token !== token || !String(data.query || '').trim()) return send(res, 403);
      return (await start(String(data.query).slice(0, 4000))) ? send(res, 200, JSON.stringify({ url: '/results' }), 'application/json') : send(res, 500);
    }
    if (path === '/wallet') { // your cards & offers, as on the PC's search page
      if (data.token !== token) return send(res, 403);
      return send(res, 200, JSON.stringify(storeWallet(data.wallet)), 'application/json');
    }
    if (['/compare', '/state', '/used', '/list', '/retry'].includes(path)) { // the results page's own requests, passed on as they are
      const r = await results(path, { method: 'POST', body }).catch(() => null);
      return r ? send(res, r.status, await r.text(), 'application/json') : send(res, 502);
    }
    send(res, 404);
  });
  server.on('error', e => { console.log(e.code === 'EADDRINUSE' ? 'The phone helper is already running.' : e.message); process.exit(e.code === 'EADDRINUSE' ? 3 : 1); });
  server.listen(PHONE_PORT, '127.0.0.1', () => console.log(`${new Date().toLocaleString()} Phone helper ready on 127.0.0.1:${PHONE_PORT}`));
}

const args = process.argv.slice(2);
if (args[0] === '--setup') await setup();
else if (args[0] === '--render') renderFromJson(args[1]);
else if (args[0] === '--ui') await ui();
else if (args[0] === '--phone') await phone();
else if (args[0] === '--phone-pin') await setPin();
else if (args[0] === '--phone-search') { for (const s of [process.stdout, process.stderr]) s.on('error', () => {}); await search(args.slice(1).join(' '), () => console.log('PHONE-RESULTS')); }
else if (args.length) await search(args.join(' '));
else console.log('Usage:\n  node qc-search.mjs --setup\n  node qc-search.mjs "amul butter 500g"\n  node qc-search.mjs "amul butter 500g, haldi 200 gm, eggs"');
