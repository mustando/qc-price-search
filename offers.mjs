// Reads bills and offers out of page text and banner pictures. Only reads; clicking is in carts.mjs.
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const linesOf = text => text.split('\n').map(s => s.replace(/[\s\u00a0\u200b]+/g, ' ').trim()).filter(Boolean);
const num = s => parseFloat(s.replace(/,/g, ''));
const today = () => ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][new Date().getDay()];

// ---------- The bill ----------
// { items, fees, feeLines: [{ name, amount }], total, minOrder, freeDelivery } or null when the page shows no bill.
// `total` is items + fees: your own wallet balance or NeuCoins used at checkout are not a discount.
export function parseBill(text) {
  const all = linesOf(text);
  const start = all.findLastIndex(l => /^(bill (details|summary)|price details|payment details|order summary)$/i.test(l));
  if (start < 0) return null;
  const lines = all.slice(start + 1, start + 45);
  // a line of nothing but amounts: "₹75", "FREE", or struck-through and charged together, "₹35 FREE"
  const amount = l => (/^((₹\s*[\d,]+(\.\d+)?|free)\s*)+$/i.test(l)
    ? Math.min(...l.match(/[\d,]+(?:\.\d+)?|free/gi).map(x => (/free/i.test(x) ? 0 : num(x)))) : null);
  // the amounts right after a label; the lowest is the one charged (the other is struck through)
  const after = (i, skip = 0) => {
    let k = i + 1;
    while (skip-- > 0 && k < lines.length && amount(lines[k]) === null) k++;
    const got = [];
    for (; k < lines.length && amount(lines[k]) !== null; k++) got.push(amount(lines[k]));
    return got.length ? Math.min(...got) : null;
  };
  const end = lines.findIndex(l => /^(to pay|grand total|total amount( payable)?|you pay|total)$/i.test(l));
  const body = end < 0 ? lines : lines.slice(0, end);
  const value = re => { const i = body.findLastIndex(l => re.test(l)); return i < 0 ? null : after(i); };
  const itemLine = value(/^(items? total|selling price|basket value|subtotal)$/i);
  const feeLines = body.map((l, i) => ({ name: l, i }))
    .filter(x => x.name.length < 45 && /\b(fees?|charges?)\b/i.test(x.name) && !/^(no|free|save|add)\b/i.test(x.name))
    .map(x => ({ name: x.name, amount: after(x.i) })).filter(x => x.amount !== null);
  const fees = feeLines.reduce((s, f) => s + f.amount, 0);
  const payable = end < 0 ? null : after(end, 2);
  // Amazon lists the item total before its savings, so what's payable minus the fees is the surer figure,
  // unless the app has already taken off your own balance (BigBasket ticks NeuCoins by itself).
  const ownMoney = body.some(l => /neucoin|wallet|balance/i.test(l));
  const items = payable !== null && !ownMoney ? payable - fees : itemLine;
  if (items === null) return null;
  const flat = all.join(' ').replace(/\s+/g, ' ');
  const find = re => { const m = flat.match(re); return m ? num(m[1]) : null; };
  const round = n => Math.round(n * 100) / 100;
  return {
    items: round(items), fees: round(fees), feeLines, total: round(items + fees),
    minOrder: find(/minimum order value ₹\s?([\d,]+)/i) || 0,
    freeDelivery: find(/(?:add|shop for)(?: items worth)? ₹\s?([\d,]+) more (?:for|to get) free delivery/i)
      ?? find(/free above ₹[\d,]+ \(unlock by adding ₹([\d,]+)/i) ?? 0,
  };
}

// ---------- Offers ----------
const BANKS = /\b(sbi|icici|hdfc|axis|indusind|kotak|idfc first|idfc|rbl|au small finance|au|yes bank|onecard|bob|bank of baroda|federal|hsbc|citi|amex|american express)\b/i;
const COBRAND = /\b(flipkart|amazon pay|swiggy|eternal|zomato|airtel|tata neu|bpcl|irctc|myntra|paytm|cred|hpcl|indianoil|makemytrip)\s+(sbi|icici|hdfc|axis|indusind|kotak|idfc first|rbl|yes bank|au)\b/i;
// Turns one offer line into an offer, e.g. "10% off up to ₹100 on ICICI cards on orders above ₹499".
// Lines that aren't a % or ₹ discount (free delivery, gift cards) give null.
export function parseOffer(line, app, from) {
  const t = line.replace(/,/g, '').replace(/\b(rs\b\.?|inr)\s*/gi, '₹');
  const pct = t.match(/(\d+(?:\.\d+)?)\s*%\s*(?:instant\s*)?(?:off|discount|cashback|savings?|up\s*to)/i);
  const flat = t.match(/(?:flat\s*)?₹\s*(\d+)\s*(?:instant\s*)?(?:off|discount|cashback)/i) || t.match(/\b(?:save|get)\s*(?:flat\s*)?₹\s*(\d+)/i);
  if (!pct && !flat) return null;
  const min = t.match(/\borders? of\s*₹\s*(\d+)/i) || t.match(/(?:above|over|min(?:imum)?(?:\s*(?:order|cart|purchase|transaction|txn|spend))?(?:\s*value)?(?:\s*of)?)\s*₹\s*(\d+)/i);
  const max = t.match(/(?:up\s*to|upto|max(?:imum)?(?:\s*(?:discount|cashback))?(?:\s*of)?)\s*₹\s*(\d+)/i);
  // A co-branded card stays whole ("Flipkart SBI"), so it only matches that card, not every SBI card.
  // A bank or card we don't know by name ("Visa Classic", "UCO Bank") is kept as written, so it fits only a card called that.
  const bank = (t.match(COBRAND) || [])[0] || (t.match(BANKS) || [])[1]
    || (t.match(/\b(?:with|on|using)\s+(?:select\s+)?([a-z][a-z ]*?)\s+(?:credit|debit)\s*cards?/i) || [])[1] || '';
  return { app, bank: bank.replace(/\b\w+/g, w => /^(sbi|icici|hdfc|rbl|au|idfc|bob|hsbc|uco)$/i.test(w) ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1).toLowerCase()),
    // "on ICICI credit cards" must not count for an ICICI debit card (and the other way round)
    cardType: /debit\s*card/i.test(t) && !/credit/i.test(t) ? 'debit' : /credit\s*card/i.test(t) && !/debit/i.test(t) ? 'credit' : '',
    kind: pct ? 'pct' : 'flat', value: +(pct || flat)[1], min: min ? +min[1] : 0, max: pct && max ? +max[1] : 0,
    text: line.trim().slice(0, 160), from };
}

// Offers that depend on something other than the cart and a card: one brand or product, a wallet or UPI app, first-time use.
const ONE_PRODUCT = l => !/not (be )?applicable|restricted|excluded/i.test(l)
  && (/\bselect(ed)?\b(?!.*\bcards?\b)/i.test(l) || /\b(on|for)\b.*\b(products|items|articles|models|range)\b/i.test(l)
    || /electronics|appliances|airpods|iphone/i.test(l));
const OTHER_PAYMENT = /\bcode \w*(?:upi|new\b|first\b)|\bupi\b|bhim|wallet|pay ?later|pay balance|amazon pay(?! icici)|google pay|paytm|mobikwik|phonepe|gift card|\bfirst\b(?! bank)(?<!idfc first)|first-ever|new (user|to)/i;

// Every offer on a coupons page or cart, with its conditions from the lines around it.
// `seen`, if given, collects every offer's own words, also the ones left out, so the page can show what each app has.
export function parseOffers(text, app, from, cartItems = 0, seen = []) {
  const lines = linesOf(text);
  // How each app lays out a coupon: the line that tells us "the title is here".
  const isTitle = i => (/^(shop for ₹|valid on)/i.test(lines[i + 1] || '') && /^(locked|apply|applied|coupon will)/i.test(lines[i + 2] || '')) // Zepto
    // Zepto, once the cart is big enough: title, Apply, CODE, Know more (the terms move below)
    || (/^(apply|applied|remove)$/i.test(lines[i + 1] || '') && /^know more$/i.test(lines[i + 3] || '') && !/^(shop for ₹|valid on)/i.test(lines[i]))
    || /^use code$/i.test(lines[i + 1] || '') // JioMart
    || /^\+ more$/i.test(lines[i + 2] || ''); // Instamart
  let blocks = lines.map((_, i) => i).filter(isTitle).map((at, n, list) => {
    const before = /^add items worth/i.test(lines[at - 1] || '') ? [lines[at - 1]] : [];
    const after = lines.slice(at + 1, Math.min(list[n + 1] ?? at + 14, at + 14));
    const end = after.findIndex(l => /^coupon code:/i.test(l)); // Instamart: the next coupon starts here, above its title
    return { title: lines[at], more: [...before, ...(end < 0 ? after : after.slice(0, end))] };
  });
  seen.push(...(blocks.length ? blocks.map(x => x.title) : lines.filter(l => l.length > 8 && l.length < 220 && (parseOffer(l, app, from) || /\d\s*% (neucoins|reward)/i.test(l)))));
  if (!blocks.length) blocks = lines.filter(l => l.length > 8 && l.length < 220).map(l => ({ title: l, more: [] }));
  const out = [];
  for (const { title, more } of blocks) {
    const o = parseOffer(title, app, from);
    if (!o || [title, ...more].some(ONE_PRODUCT) || OTHER_PAYMENT.test(title)) continue;
    const most = title.replace(/,/g, '').match(/orders? of (?:inr|₹)\s*\d+ to (?:inr|₹)\s*(\d+)/i);
    if (most && cartItems > +most[1]) continue; // "on orders of INR 599 to INR 1,198"
    if (o.kind === 'flat' && /up\s*to/i.test(title)) continue; // "upto ₹50 cashback" promises no amount
    const rest = more.join(' ').replace(/,/g, '');
    const days = (rest.match(/only on ([a-z, &]*day[a-z, &]*)/i) || [])[1];
    if (days && !days.toLowerCase().includes(today())) continue; // e.g. "only on Sundays"
    if (days) o.days = days.toLowerCase();
    if (most) o.most = +most[1];
    const min = rest.match(/(?:above|minimum (?:order )?value of)\s*(?:rs\.?|₹)\s*(\d+)/i);
    const more2 = rest.match(/(?:shop for|items worth|products worth) ₹\s*(\d+(?:\.\d+)?) more/i);
    if (!o.min) o.min = min ? +min[1] : 0;
    // "Add ₹999 more" is the surer figure: Instamart doesn't count butter, milk or ghee towards "above ₹999"
    if (more2) o.min = Math.max(o.min, Math.round(cartItems + +more2[1]));
    const max = rest.match(/(?:up\s*to|max(?:imum)? discount[a-z ]*)\s*₹\s*(\d+)/i);
    if (o.kind === 'pct' && !o.max && max) o.max = +max[1];
    if (!o.bank && o.cardType) continue; // some bank's card, but the bank's name wasn't recognised
    if (!o.bank && !o.min && !o.max) continue; // a bare "5% off" with no stated terms can't be relied on
    out.push(o);
  }
  return [...new Map(out.map(o => [[o.bank, o.cardType, o.kind, o.value, o.min].join(), o])).values()];
}

// The cashback Amazon's cart says this order gets: "You also get ₹50 cashback!", with "on orders above ₹499" further down.
export function cartCashback(text, app, items) {
  const flat = linesOf(text).join(' ').replace(/,/g, ''), got = flat.match(/you also get ₹\s*(\d+) cashback/i);
  if (!got) return null;
  const above = flat.match(/cashback on orders above ₹\s*(\d+)/i), min = above ? +above[1] : items;
  return { app, bank: '', cardType: '', kind: 'flat', value: +got[1], min, max: 0, promo: true, from: 'cart', text: `₹${got[1]} cashback above ₹${min}` };
}

// ---------- Banner pictures ("₹50 cashback above ₹499") ----------
const CACHE = resolve(import.meta.dirname, 'banner-cache.json'); // a picture never changes, so each is read once
const CACHE_V = 4; // raised when the reading improves, so that pictures read wrongly before are read again
const loadCache = () => { try { const c = JSON.parse(readFileSync(CACHE, 'utf8')); return c.v === CACHE_V ? c : {}; } catch { return {}; } };
const OCR = resolve(import.meta.dirname, 'ocr.ps1');
const READS = resolve(import.meta.dirname, 'banner-reads.json');
const readReads = () => { try { return JSON.parse(readFileSync(READS, 'utf8')); } catch { return {}; } };

// pictures: { name: dataUrl } -> { name: lines }
async function readText(pictures) {
  const dir = mkdtempSync(join(tmpdir(), 'qc-ocr-'));
  try {
    for (const [k, url] of Object.entries(pictures)) writeFileSync(join(dir, `${k}.png`), Buffer.from(url.split(',')[1], 'base64'));
    const { stdout } = await promisify(execFile)('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', OCR, '-Folder', dir], { encoding: 'utf8', maxBuffer: 1 << 24, timeout: 90000, windowsHide: true });
    return Object.fromEntries(linesOf(stdout).map(l => JSON.parse(l)).map(r => [r.file.replace(/\.png$/, ''), r.lines]));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// OCR sees "₹" as "*", "?", "#", "e", "f"... : turn that back into "₹" when a number follows. Before that, letters read in place
// of digits inside an amount ("5O", "SO", "4g9"): the big round digits on Amazon's coins come out as letters on some PCs.
const DIGIT = { o: '0', O: '0', D: '0', Q: '0', S: '5', s: '5', l: '1', I: '1', '|': '1', g: '9', B: '8', Z: '2', z: '2' };
const digits = t => t.replace(/(^|[\s₹*#(])([\doODQSslI|gBZz]{2,5})(?=$|[\s.,)]|off|\b)/g, (m, a, w) => (/\d/.test(w) && !/^[a-z]+$/i.test(w) ? a + w.replace(/[^\d]/g, c => DIGIT[c]) : m));
const rupees = t => digits(t).replace(/(^|[\s(])[*?#ef€£¥R:=]{1,2}\s?(?=\d)/g, '$1₹');
// One reading of an amount: { n, sure }. Not sure = no ₹ was seen, so its first digit may be the ₹ itself ("₹499" read as "7499").
const amountIn = t => { const s = rupees(t).replace(/,/g, ''), m = s.match(/^[^\da-z]*(\d{2,5})[^\da-z%]*$/i); return m ? { n: +m[1], sure: /[₹*]/.test(s) } : null; };
const noSign = n => +String(n).slice(1);

// Several readings of one amount, when none of them settles whether a leading 7 is the ₹: worth another look.
export const unsettled = list => {
  const seen = list.filter(r => r && r.n);
  return !seen.some(r => r.sure || seen.some(x => x.n === noSign(r.n))) && seen.filter(r => /^7/.test(r.n)).length >= seen.length * 2 / 3;
};
// The amount they show: the most common of those where the ₹ was seen. Without any, "7499" or "4499" next to "499" is a
// misread ₹, and so is a 7 that starts nearly all of them: the ₹ is always printed, and no reading showed it as anything else.
export function vote(list) {
  const seen = list.filter(r => r && r.n), sure = seen.filter(r => r.sure);
  if (!seen.length) return null;
  const all7 = unsettled(seen);
  const ns = (sure.length ? sure : seen).map(r => r.n);
  const fixed = sure.length ? ns : ns.map(n => ((all7 && /^7/.test(n) && noSign(n) >= 10) || (/^[47]/.test(n) && ns.includes(noSign(n))) ? noSign(n) : n));
  const count = n => fixed.filter(x => x === n).length;
  return fixed.reduce((a, b) => (count(b) > count(a) ? b : a));
}

// A last check on "₹200 above ₹1499", whatever the readings agreed on: PCs differ in how they misread the ₹. No grocery offer
// asks for ₹10,000, gives under 2% or over 40% of its minimum, so then the first digit of one of them is the ₹; and if both
// start with a 7, both 7s are. Returns [value, min], or null when they still make no sense.
export function sensible(value, min) {
  if (!value || !min) return null;
  const ok = (v, m) => v >= 10 && m < 10000 && v >= m * 0.02 && v <= m * 0.4, v7 = noSign(value), m7 = noSign(min);
  if (/^7/.test(value) && /^7/.test(min) && ok(v7, m7)) return [v7, m7];
  return [[value, min], [value, m7], [v7, min], [v7, m7]].find(x => ok(...x)) || null;
}

// Pairs each "above ₹499" in a banner with the amount printed above it. Returns [{ value, min, box, minBox }] with readings, value null if unread.
export function tiersIn(lines) {
  const overlap = (a, b) => Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 0;
  return lines.filter(l => /^above\b/i.test(l.t)).map(a => {
    const same = amountIn(a.t.replace(/^above/i, ''));
    const below = lines.filter(l => l !== a && overlap(l, a) && l.y > a.y && l.y - a.y < a.h * 2.5).sort((p, q) => p.y - q.y)[0];
    const min = same ?? (below ? amountIn(below.t) : null);
    const over = lines.filter(l => l !== a && overlap(l, a) && l.y < a.y && a.y - (l.y + l.h) < a.h).sort((p, q) => q.y - p.y)[0];
    if (!min || (over && amountIn(over.t) === null && /[a-z]{3}/i.test(over.t))) return null; // "Free Delivery above ₹99"
    return { value: over ? amountIn(over.t) : null, min, box: a, minBox: same ? a : below };
  }).filter(Boolean);
}

// Reads the promotional pictures near the top of an app's home page into offers.
// Opens a tab behind the one you are looking at (context.newPage() would switch to it). One at a time, so that two apps
// opening a tab at the same moment don't both get the same one.
let opening = Promise.resolve();
export const newTab = context => (opening = opening.catch(() => {}).then(async () => {
  const cdp = await context.browser().newBrowserCDPSession();
  const [page] = await Promise.all([context.waitForEvent('page'), cdp.send('Target.createTarget', { url: 'about:blank', background: true })]);
  await cdp.detach();
  return awake(page);
}));

// Chrome draws a tab that is out of view once a second, too slow for clicks. While something records it, it draws at full
// speed: so ask for tiny pictures and throw them away. Ends by itself when the tool lets go of the tab.
export async function awake(page) {
  const cdp = await page.context().newCDPSession(page);
  cdp.on('Page.screencastFrame', f => cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {}));
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 64, maxHeight: 64 });
  return page;
}

export async function readBanners(context, p) {
  const cache = loadCache(), home = cache['home ' + p.name];
  if (home && Date.now() - home.at < 6 * 3600 * 1000) return home.pictures.flatMap(src => cache[src] || []);
  const page = await newTab(context);
  try {
    await page.goto(p.home, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(5000);
    for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, 700); await page.waitForTimeout(500); }
    const found = await page.evaluate(() => [...new Set([...document.querySelectorAll('img')].filter(i => {
      const r = i.getBoundingClientRect();
      return r.width >= 250 && r.width > r.height * 1.25 && r.top + scrollY < 3500;
    }).map(i => i.currentSrc || i.src).filter(s => s.startsWith('http')))].slice(0, 14));
    await page.goto('about:blank');
    const fresh = found.filter(src => !cache[src]), logs = {};
    const urls = {};
    for (const [n, src] of fresh.entries()) {
      const r = await context.request.get(src, { timeout: 15000 }).catch(() => null);
      if (r?.ok()) urls[n] = `data:${r.headers()['content-type'] || 'image/png'};base64,${(await r.body()).toString('base64')}`;
    }
    // Each picture at three sizes; different sizes miss different numbers.
    const draw = (jobs) => page.evaluate(async jobs => {
      const out = {};
      for (const { key, url, scale, crop, sharp } of jobs) {
        const img = new Image(); img.src = url;
        try { await img.decode(); } catch { continue; }
        const c = document.createElement('canvas'), g = c.getContext('2d');
        if (crop) { // an amount on its own reads badly; between two words it reads well
          const px = 70 * scale, w = crop.w * scale, h = crop.h * scale;
          g.font = `bold ${px}px Arial`; const lead = g.measureText('Save').width + 20;
          c.width = lead + w + px * 2.2; c.height = h + 40;
          g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.fillStyle = '#000'; g.font = `bold ${px}px Arial`;
          g.fillText('Save', 10, h * .8 + 20); if (sharp) g.filter = 'grayscale(1) contrast(4)'; g.drawImage(img, crop.x, crop.y, crop.w, crop.h, lead, 20, w, h); g.filter = 'none'; g.fillText('off', lead + w + 8, h * .8 + 20);
        } else { c.width = img.width * scale; c.height = img.height * scale; g.drawImage(img, 0, 0, c.width, c.height); }
        out[key] = c.toDataURL('image/png');
      }
      return out;
    }, jobs);
    const SCALES = [0.5, 0.75, 1];
    const read = Object.keys(urls).length ? await readText(await draw(Object.entries(urls)
      .flatMap(([n, url]) => SCALES.map((scale, s) => ({ key: `${n}_${s}`, url, scale }))))) : {};
    for (const [n, url] of Object.entries(urls)) {
      const reads = SCALES.map((scale, s) => (read[`${n}_${s}`] || []).map(l => ({ t: rupees(l.t), x: l.x / scale, y: l.y / scale, w: l.w / scale, h: l.h / scale })));
      const whole = reads.flat().map(l => l.t).join(' ');
      // what was read, kept in banner-reads.json so that a misreading on another PC can be looked at
      const log = reads.map((ls, s) => [SCALES[s], ls.map(l => l.t).join(' | ')]);
      logs[fresh[n]] = log;
      const offers = [];
      const add = o => { if (o && !offers.some(x => x.bank === o.bank && x.min === o.min && x.value === o.value)) offers.push({ ...o, img: fresh[n] }); };
      // Coins: "₹50 above ₹499", possibly several side by side
      if (/cashback|\boff\b/i.test(whole)) {
        const spots = [];
        for (const t of reads.flatMap(tiersIn)) {
          const s = spots.find(x => Math.abs(x.box.x - t.box.x) < 40 && Math.abs(x.box.y - t.box.y) < 40);
          if (s) { s.values.push(t.value); s.mins.push(t.min); } else spots.push({ box: t.box, minBox: t.minBox, values: [t.value], mins: [t.min] });
        }
        // an amount not read, or perhaps with its ₹ read as a 7: crop just that part and try again
        const lookAgain = async (url, crop) => Object.entries(await readText(await draw([.4, .5, .6, .75, .85, 1].flatMap((scale, k) => [false, true].map(sharp => ({ key: `c${k}${sharp ? 's' : ''}`, url, scale, crop, sharp }))))))
          .map(([k, ls]) => { // the tool wrote "Save" and "off" around the amount, so what is between them is the amount even when read as letters ("SO")
          const t = rupees(ls.map(l => l.t).join(' ').replace(/(save\s+[^\d\s]?)([oODQSslI|gBZz]{2,5})(?=[.,]?\s*off)/i, (m, a, w) => a + w.replace(/./g, c => DIGIT[c]))).replace(/,/g, ''); log.push([k, t]); return t.match(/([₹*]?)\s*(?<!\d)(\d{2,5})\D*off/i); }).map(m => m && { n: +m[2], sure: !!m[1] });
        for (const s of spots) {
          const b = s.box, m = s.minBox;
          if (unsettled(s.values)) s.values.push(...await lookAgain(url, { x: Math.max(0, b.x - b.w * .35), y: Math.max(0, b.y - b.h * 2.9), w: b.w * 1.7, h: b.h * 2.7 }));
          if (unsettled(s.mins)) s.mins.push(...await lookAgain(url, { x: Math.max(0, m.x - m.h * .6), y: Math.max(0, m.y - m.h * .2), w: m.w + m.h * .75, h: m.h * 1.4 }));
        }
        for (const s of spots) {
          const [value, min] = sensible(vote(s.values), vote(s.mins)) || [];
          if (!value) continue; // misread
          const back = /cashback/i.test(whole);
          add({ app: p.name, bank: '', cardType: '', kind: 'flat', value, min, max: 0, promo: back, from: 'home page',
            text: `₹${value} ${back ? 'cashback' : 'off'} above ₹${min}` });
        }
      }
      // One-line banners: "Flat ₹50 Off on orders above ₹1,099", "10% Instant Discount on SBI Debit Cards"
      const signs = whole.includes('₹'), bare = /\b(above|over|up ?to|flat|save|get)\s+7(?=\d{2,4}\b)/gi;
      for (const l of reads.flat()) {
        if (!signs) l.t = l.t.replace(bare, '$1 ₹'); // no ₹ seen anywhere in this picture: they were read as 7s
        const o = parseOffer(l.t, p.name, 'home page');
        if (o && o.kind === 'flat' && o.min) { const fit = sensible(o.value, o.min); if (!fit) continue; [o.value, o.min] = fit; }
        if (o && !/\b(above|over|up ?to)\s+\d{2}/i.test(l.t) && (o.min || o.bank) && !ONE_PRODUCT(l.t) && !(o.kind === 'flat' && o.value > o.min * 0.4)) add(o);
      }
      cache[fresh[n]] = offers;
    }
    const add = Object.fromEntries(fresh.map(src => [src, cache[src]]).filter(([, v]) => v));
    if (found.length) add['home ' + p.name] = { at: Date.now(), pictures: found };
    writeFileSync(CACHE, JSON.stringify({ ...loadCache(), ...add, v: CACHE_V }, null, 1));
    if (Object.keys(logs).length) writeFileSync(READS, JSON.stringify({ ...readReads(), [p.name]: { at: new Date().toISOString(), pictures: Object.fromEntries(Object.entries(logs).map(([src, log]) => [src, { offers: (cache[src] || []).map(o => o.text), log }])) } }, null, 1));
    return found.flatMap(src => cache[src] || []);
  } finally { await page.close().catch(() => {}); }
}
