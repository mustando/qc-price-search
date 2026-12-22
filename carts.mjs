// Empties, fills and reads one app's cart in the tool's Chrome window. Never pays: every click goes through
// safeClick, which refuses any button that places an order or pays.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cartCashback, parseBill, parseOffers } from './offers.mjs';
import { ADDRESS } from './settings.mjs';

const EXTRACTOR = readFileSync(join(import.meta.dirname, 'chrome-extension', 'extractor.js'), 'utf8');
// minus: the cart's "one less" buttons. checkout: the bill (delivery fee) only shows one step after the cart.
// Blinkit's are only those in its cart pop-up: the page under it has the same buttons on products you have in the cart.
// row: the "one less" buttons that are part of a counter, where minus also has others.
// coupons: what to click, in order, to list the cart's coupons and card offers.
const CARTS = {
  Blinkit: { url: 'https://blinkit.com/', minus: '[role=dialog] [class*=AddToCart__AddMinusIcon]', bar: /^\d+ items?\s*₹/ },
  Zepto: { url: 'https://www.zepto.com/?cart=open', minus: '[data-testid$="minus-btn"]', coupons: ['View all coupons', 'Payment Offers'] },
  'Flipkart Minutes': { url: 'https://www.flipkart.com/viewcart?marketplace=HYPERLOCAL', minus: '[data-qc-minus]' },
  'Amazon Now': { url: 'https://www.amazon.in/tez/browse/cart?qcbrand=qqfsWw9RkO', minus: 'button[aria-label="Decrease quantity"]' },
  JioMart: { url: 'https://www.jiomart.com/cart/bag', minus: '.cart__removeAllButton, .cart-item__quantityBtnMinus', row: '.cart-item__quantityBtnMinus', coupons: ['Apply coupon'] },
  BigBasket: { url: 'https://www.bigbasket.com/basket/', minus: '#decrement', checkout: 'Proceed to Checkout' },
};

const FORBIDDEN = /place\s*(the\s*)?order|\bpay\b|buy\s*now|order\s*now|confirm\s*order|swipe|donat|\btip\b/i;
// Clicks in the tab where it is, behind the one you are looking at. Callers that give a timeout try again themselves; for
// the others, a click that fails brings the tab to the front for a second try. Those take turns, so that two apps don't
// push each other away. noWaitAfter: a click that landed is done, however slow the page it leads to.
let turn = Promise.resolve();
const click = async (locator, timeout) => {
  const press = () => locator.click({ timeout: timeout || 10000, noWaitAfter: true });
  if (timeout) return press();
  await press().catch(() => (turn = turn.catch(() => {}).then(async () => { await locator.page().bringToFront(); await press(); })));
};
async function safeClick(locator, timeout) {
  const label = await locator.evaluate(e => `${e.innerText || ''} ${e.getAttribute('aria-label') || ''} ${e.closest('button,a,[role=button]')?.innerText || ''}`, undefined, { timeout: timeout || 10000 });
  if (FORBIDDEN.test(label) && label.length < 200) throw new Error(`refused to click "${label.trim().slice(0, 40)}"`);
  await click(locator, timeout);
}
const textOf = page => page.evaluate(() => document.body.innerText);

// Does the cart page show a bill, or anything to take out?
async function hasItems(page, app) {
  if (app === 'Flipkart Minutes') await markFlipkartMinus(page);
  const text = await textOf(page);
  return !!parseBill(text) || /subtotal:/i.test(text) || await page.locator(CARTS[app].minus).locator('visible=true').count() > 0;
}

// The same page width whatever the size of the window: in a narrow one Blinkit shows its phone layout, with the cart
// button outside the page. Playwright lets go of it when the tool detaches, so you see the page at your own size.
const setWidth = page => page.setViewportSize({ width: 1280, height: 800 });

// Opens the cart. Returns true as soon as it shows items, or false if it still shows none after 10 seconds: a page saying
// "Your cart is empty" proves nothing, Zepto shows that for several seconds before a full cart loads.
async function openCart(page, app) {
  const c = CARTS[app];
  await setWidth(page);
  await page.goto(c.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  let full = false; // Blinkit's cart button was there, so the cart has items even if it doesn't open
  // JioMart's cart hangs while loading more often than not, and shows within 2 seconds otherwise: open it again every 3
  // seconds, and take it as empty only if it says so for a second.
  const jio = app === 'JioMart';
  let opened = Date.now(), empty = 0;
  for (const t = Date.now(); Date.now() - t < (jio ? 60000 : 10000);) {
    await page.waitForTimeout(400);
    if (c.bar) { // Blinkit: the cart opens from the "1 item ₹75" button; no button = empty cart
      const found = await page.evaluate(re => {
        const b = [...document.querySelectorAll('div,button')].filter(e => new RegExp(re).test((e.innerText || '').replace(/\n/g, ' ')) && e.innerText.length < 30).at(-1);
        b?.setAttribute('data-qc-bar', '1');
        return !!b;
      }, c.bar.source).catch(() => false);
      full ||= found;
      // the button can be redrawn while the cart loads: then mark it again and retry
      if (found && await click(page.locator('[data-qc-bar]').first(), 3000).then(() => true, () => false)) { await page.waitForTimeout(2000); return true; }
    } else if (await hasItems(page, app).catch(() => false)) return true;
    if (!jio) continue;
    empty = /your cart is empty/i.test(await textOf(page).catch(() => '')) ? empty + 1 : 0;
    if (empty >= 3) return false;
    if (!empty && Date.now() - opened > 3000) { await page.goto(c.url, { waitUntil: 'domcontentloaded', timeout: 45000 }); opened = Date.now(); }
  }
  return full || jio;
}

// Flipkart's minus has no name: it is the first of the two clickable pictures around a bare quantity.
const markFlipkartMinus = page => page.evaluate(() => {
  document.querySelectorAll('[data-qc-minus]').forEach(e => e.removeAttribute('data-qc-minus'));
  for (const e of document.querySelectorAll('div,span')) {
    if (e.children.length || !/^\d{1,2}$/.test((e.innerText || '').trim()) || e.closest('a')) continue;
    let q = e;
    for (let i = 0; i < 4 && q.parentElement; i++) {
      q = q.parentElement;
      const pair = [...q.querySelectorAll('[style*="cursor: pointer"]')].filter(x => x.querySelector('img') && !x.innerText.trim());
      if (pair.length === 2) { pair[0].setAttribute('data-qc-minus', '1'); break; }
    }
  }
});

// "Remove this item?" pop-ups
async function confirmRemoval(page) {
  const yes = page.locator('[role=dialog] button, [class*=odal] button').filter({ hasText: /^(yes|remove|yes, remove|remove all|confirm)$/i }).locator('visible=true').first();
  if (await yes.count()) { await safeClick(yes).catch(() => {}); await page.waitForTimeout(1200); }
}

// Takes everything out of the cart. Returns true when it is empty: opened again from scratch, it shows nothing to take
// out. If something is left (a click can miss while the PC is busy, or the app lags behind), it goes again.
export async function emptyCart(page, app) {
  const c = CARTS[app];
  for (let round = 0; round < 4; round++) {
    if (!await openCart(page, app)) return true;
    for (let clicks = 0, misses = 0; clicks < 80 && misses < 2;) {
      if (app === 'Flipkart Minutes') await markFlipkartMinus(page);
      const minus = page.locator(c.minus).locator('visible=true').first();
      if (!await minus.count()) { misses++; await page.waitForTimeout(1500); continue; }
      clicks++;
      // a cart that redraws itself can take the button away mid-click: look again
      try { await safeClick(minus, 3000); misses = 0; } catch { misses++; }
      await page.waitForTimeout(1200);
      await confirmRemoval(page);
    }
  }
  return false;
}

// Searches an item, finds the product chosen on the results page and adds it. Returns 'added' or what went wrong.
async function addItem(page, p, it) {
  const url = p.search(encodeURIComponent(it.query));
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  if (p.prepare) await p.prepare(page, url, it.query);
  const find = () => page.evaluate(`${EXTRACTOR}\naddToCartInPage(${JSON.stringify({ name: it.name, price: it.price, dry: true })})`);
  for (let t = Date.now(), scrolled = false; Date.now() - t < 22000;) { // wait for the results to load
    await page.waitForTimeout(500);
    if (!scrolled && Date.now() - t > 8000) { scrolled = true; await page.mouse.wheel(0, 900); }
    if (!(await find().catch(() => ({}))).found) continue;
    await page.waitForTimeout(500); // let the page finish drawing, or the click can get lost
    if (!(await find()).found) continue;
    // a real mouse click: some apps (Flipkart) ignore clicks sent by page code. The page can redraw the button while the
    // click waits for its turn: then find it again.
    if (!await safeClick(page.locator('[data-qc-add]').first(), 3000).then(() => true, () => false)) continue;
    const size = () => page.evaluate(`${EXTRACTOR}\naddSizeInPage(${JSON.stringify({ price: it.price, dry: true })})`);
    let picked = false;
    for (let k = 0; k < 16; k++) {
      await page.waitForTimeout(500);
      if (!picked && (await size()).found) { // a size picker opened: add the picked size
        picked = true;
        await safeClick(page.locator('[data-qc-add]').first());
        await page.waitForTimeout(1500);
        const done = page.locator('button').filter({ hasText: /^confirm$/i }).locator('visible=true').first(); // JioMart's picker
        if (await done.count()) { await safeClick(done); await page.waitForTimeout(1500); } else await page.keyboard.press('Escape');
        continue;
      }
      // added = the card's Add has turned into a quantity counter. Then give the app a moment to save it.
      if (k > 1 && !(await find()).found) { await page.waitForTimeout(1200); return 'added'; }
    }
    return 'not confirmed';
  }
  return 'no Add button found';
}

// Flipkart lists its card offers on the page with the payment options: cart, address, order summary, then that page. Only
// opens and reads it: nothing on it is clicked. On the cart page "Place order" just starts those steps, so this is the one
// place where the tool presses a button of that name, and only while the address bar says it is the cart.
async function flipkartOffers(page) {
  const path = () => new URL(page.url()).pathname;
  const order = page.getByText('Place order', { exact: true }).locator('visible=true').first();
  if (!path().startsWith('/viewcart') || !await order.count()) return '';
  await click(order);
  const next = page.getByText('Continue', { exact: true }).locator('visible=true').first();
  for (const t = Date.now(); Date.now() - t < 12000 && !path().startsWith('/viewcheckout');) {
    await page.waitForTimeout(700);
    if (await page.getByText('Select Delivery Address').locator('visible=true').count()) {
      await safeClick(page.getByText(ADDRESS).locator('visible=true').last(), 3000).catch(() => {});
      await page.waitForTimeout(1500);
    }
  }
  if (!path().startsWith('/viewcheckout')) return '';
  await next.waitFor({ timeout: 12000 });
  // the terms are in what Flipkart sends for that page; once drawn, the page itself no longer holds them
  let html = '';
  const listen = async r => { if (r.url().includes('flipkart.com/payments')) { const t = await r.text().catch(() => ''); if (t.includes('"offerDescription"')) html = t; } };
  page.on('response', listen);
  try {
    for (let i = 0; i < 4 && !page.url().includes('/payments'); i++) { // the button shows before it works
      await safeClick(next, 3000).catch(() => {});
      await page.waitForURL(u => u.pathname.startsWith('/payments'), { timeout: 4000, waitUntil: 'commit' }).catch(() => {});
    }
    for (const t = Date.now(); Date.now() - t < 8000 && !html;) await page.waitForTimeout(300);
  } finally { page.off('response', listen); } // the tab is used again: listeners must not pile up on it
  return [...html.matchAll(/"offerDescription":\{[^{}]*?"text":("(?:[^"\\]|\\.)*")/g)].map(m => JSON.parse(m[1])).join('\n');
}
// BigBasket's payment options sit in a frame of their own, which loads some seconds after the page.
async function bigbasketOffers(page) {
  let text = '', same = 0;
  for (const t = Date.now(); Date.now() - t < 14000 && same < 5;) { // it fills in stages: until it stays the same for 3 seconds
    await page.waitForTimeout(600);
    const frame = page.frames().find(f => /juspay/.test(f.url()));
    const now = frame ? await frame.evaluate(() => document.body.innerText).catch(() => '') : '';
    same = /payment methods/i.test(now) && now === text ? same + 1 : 0;
    text = now;
  }
  return text;
}

// Sets how many of each item the open cart holds: presses + or − until its counter says so. That also takes out an extra
// one if an app counted an Add twice. A count of 0 takes the item out. Returns what went wrong, or ''.
async function setCounts(page, app, items) {
  const rows = async () => {
    if (app === 'Flipkart Minutes') await markFlipkartMinus(page);
    return page.evaluate(`${EXTRACTOR}\ncartRowsInPage(${JSON.stringify({ minus: CARTS[app].row || CARTS[app].minus, items })})`);
  };
  const look = i => rows().then(r => r[i], () => null);
  const short = (row, it) => (row && row.qty < (it.count ?? 1) ? `only ${row.qty} of ${it.count} ${it.name} could be added` : '');
  let pressed = false;
  for (const [i, it] of items.entries()) {
    const want = it.count ?? 1;
    let row = await look(i);
    // a cart can take a while to draw its rows (Blinkit's pop-up): wait, and open it again once
    for (const t = Date.now(); !row && Date.now() - t < 12000; row = await look(i)) await page.waitForTimeout(500);
    if (!row) { await openCart(page, app); for (const t = Date.now(); !row && Date.now() - t < 8000; row = await look(i)) await page.waitForTimeout(500); }
    for (let n = 0, missed = 0; row && row.qty !== want && n < 40 && missed < 2; n++) {
      const before = row.qty;
      pressed = true;
      await safeClick(page.locator(before < want ? `[data-qc-more="${i}"]` : `[data-qc-less="${i}"]`).first(), 3000).catch(() => {});
      for (const t = Date.now(); Date.now() - t < 4000;) { // until the counter moves
        await page.waitForTimeout(400);
        if (!want) await confirmRemoval(page);
        let now = await look(i);
        if (!want) { // gone once it stays away for 3 seconds: JioMart's cart is blank for a moment after each change
          for (let k = 0; k < 6 && !now; k++) { await page.waitForTimeout(500); now = await look(i); }
          if (!now) { row = null; break; }
        }
        if (now) row = now;
        if (row.qty !== before) break;
      }
      missed = row?.qty === before ? missed + 1 : 0;
    }
    if (short(row, it)) return short(row, it);
    if (!row && want > 1) return `could not set ${want} of ${it.name} in the cart`;
  }
  if (!pressed) return '';
  // Let the app work out the bill again. Over its limit, Flipkart shows the higher number for 2 seconds, then takes it back.
  await page.waitForTimeout(3000);
  const now = await rows().catch(() => []);
  return items.map((it, i) => short(now[i], it)).find(Boolean) || '';
}

// The bill, and the coupons and card offers the cart lists.
async function readCart(page, app, items, gone = []) {
  const c = CARTS[app];
  await openCart(page, app);
  const wrong = await setCounts(page, app, [...items, ...gone.map(it => ({ ...it, count: 0 }))]);
  if (wrong) return { error: wrong };
  if (c.checkout) { await safeClick(page.getByText(c.checkout, { exact: true }).last()); await page.waitForTimeout(4000); }
  if (app === 'Blinkit') { // the fee depends on the address: pick yours if it asks
    const bill = parseBill(await textOf(page));
    const proceed = page.getByText('Proceed', { exact: true }).last();
    if (bill && await proceed.count()) {
      await safeClick(proceed); await page.waitForTimeout(3000);
      const home = page.getByText(ADDRESS).last();
      if (await home.count()) { await click(home); await page.waitForTimeout(4000); }
    }
  }
  let text = '', bill = null;
  for (let t = Date.now(), before = ''; Date.now() - t < 20000;) { // until two looks in a row read the same bill: fees can load last
    await page.waitForTimeout(900);
    text = await textOf(page); bill = parseBill(text);
    if (bill && JSON.stringify(bill) === before) break;
    before = JSON.stringify(bill);
  }
  if (!bill) return { bill: null, offers: [], seen: [], stack: false };
  let pages = [text];
  for (const label of c.coupons || []) {
    const link = page.getByText(label, { exact: true }).locator('visible=true').first();
    if (!await link.count()) continue;
    await safeClick(link).catch(() => {});
    await page.waitForTimeout(3000);
    pages.push(await textOf(page));
  }
  if (!c.coupons) pages = [text];
  else pages = pages.slice(1);
  // offers shown with the payment options; if that page doesn't open, the cart's own total still stands
  const payment = { 'Flipkart Minutes': flipkartOffers, BigBasket: bigbasketOffers }[app];
  if (payment) pages = [await payment(page).catch(() => '')];
  const seen = [];
  const offers = [...new Map(pages.flatMap(t => parseOffers(t, app, 'cart', bill.items, seen)).map(o => [o.text + o.min, o])).values()];
  const back = cartCashback(text, app, bill.items);
  if (back) { // counted, so not also among the offers you can't use
    offers.push(back);
    seen.splice(0, seen.length, ...seen.filter(l => !/^(you also get )?₹\s*[\d,]+ cashback!?$/i.test(l)));
  }
  if (/^cashback unlocked/im.test(text)) seen.unshift('Cashback unlocked (the cart page does not say how much, so it is not counted)'); // JioMart
  return { bill, offers, seen: [...new Set(seen)], stack: pages.some(t => /coupons and payment offers together/i.test(t)) };
}

// Adds one product: 'added', 'not confirmed' or 'no Add button found'.
async function addOne(page, p, it) {
  let status = await addItem(page, p, it);
  if (status === 'no Add button found') status = await addItem(page, p, it); // a slow page: one more try
  // JioMart often ignores the click: press again. No Add button any more = it was added after all. Only there: in an app
  // that shows an add some other way, pressing again would add it twice.
  if (p.name === 'JioMart' && status === 'not confirmed') {
    for (let k = 0; k < 3 && status === 'not confirmed'; k++) status = await addItem(page, p, it);
    if (status === 'no Add button found') status = 'added';
  }
  return status;
}

// What to change in a cart that holds `had` so that it holds `items`: { added, gone }; quantities are set in the cart.
// gone = null: empty it and fill it from scratch, as nothing is known to be in it, or one product is on the list twice, which
// can't be told apart. Used for every app, Instamart included.
export function cartChange(had, items) {
  const key = it => it.name + '|' + it.price, keys = l => new Set(l.map(key));
  if (!had || !items || keys(had).size < had.length || keys(items).size < items.length) return { added: items, gone: null };
  return { added: items.filter(it => !keys(had).has(key(it))), gone: had.filter(it => !keys(items).has(key(it))) };
}

// The whole job for one app. `step(text)` reports progress. `had` = what the tool last put in this cart, if it is still
// there: then only the difference is changed. The total check at the end shows if that went wrong.
export async function cartFor(page, p, items, step, had = null) {
  const { added, gone } = cartChange(had, items);
  if (!gone) {
    step('emptying the cart');
    if (!await emptyCart(page, p.name)) return { error: 'could not empty the cart, so its total would be wrong' };
  }
  const missing = [];
  for (const [i, it] of added.entries()) {
    step(`adding ${i + 1} of ${added.length}`);
    if (await addOne(page, p, it) === 'no Add button found') missing.push(it);
  }
  // No Add button can mean it is in the cart already: its card shows a counter instead (BigBasket). Then it counts as
  // added; the counts and the total check below make sure the cart is right.
  if (missing.length && await openCart(page, p.name).catch(() => false)) {
    const rows = await page.evaluate(`${EXTRACTOR}\ncartRowsInPage(${JSON.stringify({ minus: CARTS[p.name].row || CARTS[p.name].minus, items: missing })})`).catch(() => []);
    missing.splice(0, missing.length, ...missing.filter((it, i) => !rows[i]));
  }
  if (missing.length) return { error: `could not add ${missing.map(it => it.name).join(', ')}` };
  step(gone?.length ? `taking out ${gone.length} and reading the fees` : 'reading delivery fee and offers');
  const cart = await readCart(page, p.name, items, gone || []);
  if (cart.error) return cart;
  if (!cart.bill) return { error: 'the cart did not show a bill' };
  const wrong = totalWrong(cart.bill, items);
  return wrong ? { ...cart, error: wrong } : cart;
}
// A cart total far from the searched prices = an item is missing or doubled; small differences are real price changes.
// Returns what is wrong, or ''. Used for every app, Instamart included.
export function totalWrong(bill, items) {
  const expected = items.reduce((s, it) => s + it.price * (it.count || 1), 0);
  return Math.abs(bill.items - expected) > Math.max(5, expected * 0.1) ? `cart shows ₹${bill.items} for the items, expected ₹${expected}` : '';
}
export const showCart = (page, app) => openCart(page, app);
