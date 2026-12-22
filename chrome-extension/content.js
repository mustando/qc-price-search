// Runs on Instamart's search and cart pages. Acts only while the QC tool is waiting for this exact search or for a
// cart step it started, so your own Instamart browsing is never read, sent or changed. It never checks out or pays.
let job = null; // what the tool asked of this page, once it is known to be the page the tool opened
(async () => {
  const query = new URLSearchParams(location.search).get('query') || '';
  const status = await chrome.runtime.sendMessage({ type: 'status' });
  if (!status) return;

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // looks again every quarter second until `look` gives something, for at most `ms`
  const until = async (look, ms) => { for (const t = Date.now(); Date.now() - t < ms;) { const r = look(); if (r) return r; await sleep(250); } return null; };
  // the page's text, once it has stopped changing for about a second
  const settled = async (text, ms) => { let before = '', same = 0; await until(() => { const now = text(); same = now && now === before ? same + 1 : 0; before = now; return same >= 4; }, ms); return before; };
  const finish = async body => { // send the result, then close this tab (the tool opened it)
    await chrome.runtime.sendMessage({ type: 'result', body: { ...body, query: status.query } });
    chrome.runtime.sendMessage({ type: 'close' });
  };
  if (location.pathname.startsWith('/instamart/cart')) {
    if (!status.cart) return;
    job = status;
    const page = () => document.body.innerText;
    const minus = () => document.querySelector('button[data-testid="add_buttons_minus"]');
    const isEmpty = () => /cart is getting lonely|cart is empty/i.test(page());
    await until(() => /bill details/i.test(page()) || isEmpty(), 12000);
    if (status.cart === 'empty') {
      for (let i = 0; i < 60 && !isEmpty(); i++) {
        const b = await until(minus, 2500);
        if (!b) break;
        const before = page();
        b.click();
        await until(() => page() !== before, 2500);
        await sleep(300);
      }
      await until(isEmpty, 3000);
      await sleep(700); // let the last change reach Instamart before this tab closes
      return finish({ emptied: isEmpty() || !/bill details/i.test(page()) });
    }
    // As many of each item as you asked for: press + or − in the cart until its counter says so.
    const rows = () => cartRowsInPage({ minus: 'button[data-testid="add_buttons_minus"]', items: status.want });
    let pressed = false;
    for (const [i, it] of (status.want || []).entries()) {
      await until(() => rows()[i], 4000);
      for (let n = 0, missed = 0; n < 40 && missed < 2; n++) {
        const row = rows()[i];
        if (!row || row.qty === it.count) break;
        pressed = true;
        const button = document.querySelector(row.qty < it.count ? `[data-qc-more="${i}"]` : `[data-qc-less="${i}"]`);
        if (!button) break; // gone while the cart redrew itself: the counts below say what it holds
        button.click();
        if (await until(() => rows()[i]?.qty !== row.qty, 4000)) missed = 0; else missed++;
        await sleep(300);
      }
    }
    if (pressed) await sleep(3000); // over the limit, an app can show the higher number for a moment and then take it back
    const now = status.want ? rows() : [], few = now.findIndex((r, i) => r && r.qty < status.want[i].count);
    const limit = few < 0 ? '' : `only ${now[few].qty} of ${status.want[few].count} ${status.want[few].name} could be added`;
    const bill = () => page().slice(Math.max(0, page().search(/bill details/i))).slice(0, 400);
    if (/bill details/i.test(page())) await settled(bill, 6000); // fees can load after the items
    const cart = page();
    let coupons = '';
    // the innermost match: the link itself also holds an arrow icon
    const link = [...document.querySelectorAll('*')].findLast(e => /^view all coupons/i.test((e.textContent || '').trim()));
    if (link) { link.click(); await until(() => /coupon code:/i.test(page()), 6000); coupons = await settled(page, 4000); }
    return finish({ cart, coupons, limit, counted: true });
  }

  if (status.query.trim().toLowerCase() !== query.trim().toLowerCase()) return;
  job = status;
  // Cart job: click the Add button of the product chosen on the results page.
  if (status.add) {
    let added = 'no Add button found (already in the cart, or sold out)';
    const onCard = () => addToCartInPage({ ...status.add, dry: true }).found;
    if (await until(onCard, 20000)) {
      await sleep(400); // let the page finish drawing, or the click can get lost
      addToCartInPage({ ...status.add, dry: false });
      let sized = false;
      const ok = await until(() => {
        // sold in several sizes: a box opens with an Add for each, and a Confirm
        if (!sized && addSizeInPage({ price: status.add.price, dry: false }).found) { sized = true; return false; }
        // added = the box counts a total, or the card's Add has turned into a quantity counter
        return sized ? /item total\D*[1-9]/i.test(document.querySelector('[role=dialog]')?.innerText || '') : !onCard();
      }, 8000);
      if (sized) [...document.querySelectorAll('[role=dialog] button')].find(b => /confirm$/i.test(b.innerText.trim()))?.click();
      await sleep(1000); // let the cart reach Instamart before this tab closes
      added = ok ? 'added' : 'clicked Add, but Instamart did not confirm (check the cart)';
    }
    return finish({ added });
  }
  // Search job: read the results.
  let products = [], before = '', same = 0;
  for (const t = Date.now(); Date.now() - t < 25000;) { // until the list stops changing: two looks for a full one, four for a short one
    window.scrollBy(0, 900); // load lazy cards and images
    await sleep(250);
    window.scrollTo(0, 0);
    await sleep(150);
    const found = extractProducts({ max: 8, query: status.query });
    if (found.length >= products.length) products = found;
    same = found.length && JSON.stringify(found) === before ? same + 1 : 0;
    before = JSON.stringify(found);
    if (same >= (found.length >= 8 ? 1 : 3)) break;
  }
  await finish({ products });
})().catch(async e => { // the page changed under it: say so at once, rather than leave the tool waiting a minute
  if (!job) return;
  await chrome.runtime.sendMessage({ type: 'result', body: { error: `the Instamart page could not be read (${e.message})`, query: job.query } }).catch(() => {});
  chrome.runtime.sendMessage({ type: 'close' });
});