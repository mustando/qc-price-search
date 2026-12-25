// Finds a product's card on a search results page by its name and price and clicks the card's own Add
// button (dry: only finds it). Returns { found }. Used to fill a cart; it never opens the cart or checks out.
function addToCartInPage({ name, price, dry }) {
  const nameWords = name.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w.length > 1).slice(0, 5);
  // the price after a ₹, or alone on its line (Instamart); not any number: "32 Ratings" is not ₹32
  const amount = String(price).replace('.', '\\.') + (String(price).includes('.') ? '0*' : '(\\.0+)?');
  const priced = new RegExp(`₹\\s*${amount}(?!\\.?\\d)|^\\s*${amount}\\s*$`, 'm');
  const visible = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const buttons = [...document.querySelectorAll('button, [role=button], div, span, a')]
    .filter(e => visible(e) && e.children.length <= 2 && (/^(add|add to cart|add to basket|add to bag)$/i.test((e.innerText || '').trim())
      // icon-only "+" buttons named for screen readers, e.g. Amazon Now's "Add Surf Excel … to cart"
      || /^add\b.*\bto (cart|basket|bag)$/i.test(e.getAttribute('aria-label') || '')));
  // a wrapper around the photo + button can also read just "ADD" (Zepto): keep only the innermost match
  const inner = buttons.filter(b => !buttons.some(o => o !== b && b.contains(o)));
  let best = null, inCart = false;
  for (const b of inner) {
    let el = b.parentElement;
    for (let d = 0; el && d < 10; d++, el = el.parentElement) {
      const raw = el.innerText || '';
      const t = raw.toLowerCase().replace(/[^a-z0-9 \n]+/g, ' ');
      if (t.length > 900) break;
      // photos in two places = we've left this button's card; never take a neighbouring card's Add
      // (Amazon Now stacks two copies of the same photo in one spot: that is still one card)
      const spots = [...el.querySelectorAll('img')].map(i => i.getBoundingClientRect()).filter(r => r.width >= 60);
      if (spots.some(r => Math.abs(r.left - spots[0].left) > 60 || Math.abs(r.top - spots[0].top) > 60)) break;
      if (nameWords.every(w => t.includes(w)) && priced.test(raw.replace(/,/g, ''))) {
        // Amazon Now's "Add one more … to cart": it is in the cart, even if a second copy of the card still shows Add
        if (/^add one more\b/i.test(b.getAttribute('aria-label') || '')) inCart = true;
        if (!best || t.length < best.len) best = { b, len: t.length };
        break;
      }
    }
  }
  document.querySelectorAll('[data-qc-add]').forEach(e => e.removeAttribute('data-qc-add'));
  if (!best || inCart) return { found: false };
  best.b.setAttribute('data-qc-add', '1'); // lets the tool press it with a real mouse click
  if (!dry) best.b.click();
  return { found: true };
}

// After Add, some apps open a size picker (a pop-up or side panel listing sizes, each with its own Add).
// Finds the Add in that pop-up on the row showing the picked price, marks it, and clicks it unless dry.
function addSizeInPage({ price, dry }) {
  const inPopup = e => { for (; e && e !== document.body; e = e.parentElement) if (getComputedStyle(e).position === 'fixed') return true; return false; };
  document.querySelectorAll('[data-qc-add]').forEach(e => e.removeAttribute('data-qc-add'));
  for (const b of document.querySelectorAll('button, [role=button], div, span')) {
    const r = b.getBoundingClientRect();
    if (!r.width || !r.height || b.children.length > 2 || !/^add$/i.test((b.innerText || '').trim()) || !inPopup(b)) continue;
    let el = b.parentElement;
    for (let d = 0; el && d < 8; d++, el = el.parentElement) {
      const raw = (el.innerText || '').replace(/,/g, '');
      if (raw.length > 150 || (raw.match(/^\s*add\s*$/gim) || []).length > 1) break; // two Adds = past this size's own row
      // Instamart draws the ₹ as a picture, so there the price is alone on its line
      if (new RegExp(`₹\\s*${price}(?!\\d)|^\\s*${price}\\s*$`, 'm').test(raw)) {
        b.setAttribute('data-qc-add', '1');
        if (!dry) b.click();
        return { found: true };
      }
    }
  }
  return { found: false };
}

// Finds each item's row in an open cart, given its name, price and how many you want. Returns [{ qty }] in the order of
// `items` (null = no row found), and marks the row's buttons data-qc-less="i" and data-qc-more="i" for the tool to press.
function cartRowsInPage({ minus, items }) {
  document.querySelectorAll('[data-qc-less],[data-qc-more]').forEach(e => { e.removeAttribute('data-qc-less'); e.removeAttribute('data-qc-more'); });
  const wordsOf = t => t.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w.length > 1);
  const rows = [];
  for (const m of document.querySelectorAll(minus)) {
    if (!m.getBoundingClientRect().width) continue;
    // the counter = the first box around the minus that also has a number and, after it, the plus
    let box = m.parentElement, more = null, qty = 0;
    // A rolling counter (Instamart) keeps the numbers before and after in the page ("2 3 4" for 3): take the one level
    // with the minus button, the others are scrolled out of view.
    const midY = e => { const r = e.getBoundingClientRect(); return r.top + r.height / 2; };
    const textY = t => { const g = document.createRange(); g.selectNodeContents(t); return midY(g); };
    for (let d = 0; box && d < 6 && !more; d++, box = box.parentElement) {
      const last = [...box.querySelectorAll('button, [style*="cursor: pointer"], [class*=AddMinusIcon]')].filter(e => !e.contains(m) && !m.contains(e)).at(-1);
      if (!last || !(m.compareDocumentPosition(last) & 4)) continue;
      const texts = document.createTreeWalker(box, NodeFilter.SHOW_TEXT), nums = [];
      for (let t = texts.nextNode(); t; t = texts.nextNode()) if (/^\s*\d{1,2}\s*$/.test(t.data) && !m.contains(t) && !last.contains(t)) nums.push(t);
      if (!nums.length) continue;
      const y = midY(m);
      qty = +nums.reduce((a, b) => (Math.abs(textY(b) - y) < Math.abs(textY(a) - y) ? b : a)).data;
      more = last;
    }
    if (!more) continue;
    let row = box;
    while (row && row !== document.body && !(row.querySelector('img') && wordsOf(row.innerText).length > 3)) row = row.parentElement;
    const said = row?.innerText.match(/\bquantity (\d{1,2})\b/i); // "…, 1 kg, quantity 3, price 96 rupees" (Instamart, for screen readers)
    if (said) qty = +said[1];
    if (row) rows.push({ less: m, more, qty, words: new Set(wordsOf(row.innerText)), text: row.innerText.replace(/,/g, '') });
  }
  // best name match first; the price tells two sizes of one product apart (a row may show it once, or times the quantity)
  const pairs = items.flatMap((it, i) => {
    const words = wordsOf(it.name);
    return rows.map(r => ({ i, r, share: words.filter(w => r.words.has(w)).length / (words.length || 1),
      priced: [it.price, Math.round(it.price * r.qty * 100) / 100].some(p => new RegExp(`(^|[^\\d.])${String(p).replace('.', '\\.')}(?!\\.?[1-9]|\\d)`).test(r.text)) }));
  }).filter(p => p.share >= 0.5).sort((a, b) => (b.share + b.priced / 2) - (a.share + a.priced / 2));
  const found = items.map(() => null), taken = new Set();
  for (const { i, r } of pairs) {
    if (found[i] || taken.has(r)) continue;
    taken.add(r); found[i] = { qty: r.qty };
    r.less.setAttribute('data-qc-less', i); r.more.setAttribute('data-qc-more', i);
  }
  return found;
}

// Shared product reader: used by qc-search.mjs (in the tool's Chrome) and by this extension (on Instamart).
// Finds product "cards" = smallest element holding an image + a price, and reads name, size, price, stock.
function extractProducts({ max, query }) {
  // Words from the search that a relevant product name should contain (ignores sizes like "400 gm").
  const words = query.toLowerCase().split(/[^a-z0-9]+/)
    .filter(w => w.length >= 3 && !/^\d+$/.test(w) && !/^(gm|gms|kg|ml|ltr|litre|pcs|pack)$/.test(w))
    // singular/plural both count: "blueberry" must keep "Blueberries", "eggs" must keep "Egg Tray"
    .map(w => w.length > 4 ? w.replace(/(ies|es|s|y)$/, '') : w);
  const isVisible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const imgs = [...document.querySelectorAll('img')].filter(i => {
    const r = i.getBoundingClientRect();
    return r.width >= 50 && r.height >= 50 && isVisible(i);
  });
  // Some sites (Instamart) draw the ₹ as an icon, so a card's prices appear as bare-number lines.
  // A "₹" amount followed by "/" is a per-unit price ("₹3.70/100 ml"), not the pack price.
  // Bare numbers count as prices only on pages that show almost no "₹" (Instamart); elsewhere
  // a bare number is usually a rating like "4.4" (Amazon Now).
  const bareOk = (document.body.innerText.match(/₹/g) || []).length < 5;
  const priceRe = text => text.includes('₹') ? /₹\s?([\d,]+(?:\.\d+)?)(?![\d.,]|\s*\/)/g
    : bareOk ? /^\s*([\d,]+(?:\.\d+)?)\s*$/gm : /(?!)/g;
  const cards = [];
  for (const img of imgs) {
    let el = img.parentElement;
    for (let d = 0; el && d < 10; d++, el = el.parentElement) {
      const text = el.innerText || '';
      if (priceRe(text).test(text)) {
        const rupees = (text.match(priceRe(text)) || []).length;
        if (el.querySelectorAll('img').length <= 5 && rupees <= 4 && text.length < 600) cards.push({ el, img });
        break;
      }
    }
  }
  // Keep outermost-but-unique cards: drop any card that contains another card.
  const unique = [...new Map(cards.map(c => [c.el, c])).values()]
    .filter(c => !cards.some(o => o.el !== c.el && c.el.contains(o.el)));

  // When it would be delivered, in the app's own words: "12 MINS" or "2 Hrs" alone on a line, or "Delivery in 2 days or more".
  const WHEN = /^\d+(\s*(-|–|to)\s*\d+)?\s*(min(ute)?|hr)s?$|^(deliver(y|ed|ing)|get it)\b.{0,12}\b(in|within)\b.{0,6}\d.{0,14}\b(min|hr|hour|day)/i;
  // Some apps (Zepto) put it under the card's text: looks as far around the card as no other card begins.
  const around = el => { while (el.parentElement && el.parentElement !== document.body && !unique.some(o => o.el !== el && !el.contains(o.el) && el.parentElement.contains(o.el))) el = el.parentElement; return el; };
  // The page's own lines, for the products that have none. "Delivery in ..." is about the products below it (JioMart puts its
  // slow ones under such a line); without one, the first bare time counts, the one at the top of the page.
  const pageLines = [], texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let t = texts.nextNode(); t; t = texts.nextNode()) {
    if (WHEN.test(t.data.trim()) && isVisible(t.parentElement) && !unique.some(c => around(c.el).contains(t))) pageLines.push({ t, text: t.data.trim() });
  }
  const pageWhen = el => (pageLines.findLast(l => /^\D/.test(l.text) && l.t.compareDocumentPosition(el) & 4) || pageLines.find(l => /^\d/.test(l.text)))?.text || '';

  const out = [];
  const seen = new Set();
  for (const { el, img } of unique) {
    const text = el.innerText;
    if (/^(sponsored|ad)$/im.test(text)) continue; // skip ads
    const lines = text.split('\n').map(s => s.trim()).filter(Boolean);
    // Ignore discount badges like "₹20 OFF" / "Save ₹15" — they are not prices. Zepto puts "OFF" on the next line.
    // Flipkart's locked "XtraSaver" price needs a bigger cart, so it isn't what you'd pay either.
    const priceText = lines.filter((l, i) => !/off|save/i.test(l) && !/^(off|save|xtrasaver)\b/i.test(lines[i + 1] || '')).join('\n');
    const prices = [...priceText.matchAll(priceRe(priceText))].map(m => parseFloat(m[1].replace(/,/g, '')));
    if (!prices.length) continue;
    const price = Math.min(...prices);
    const mrp = Math.max(...prices);
    // Shortest matching line, so "175 g" wins over a name like "5 Pcs - Wheat Chapati".
    const qty = lines.filter(l => /^\d+(\.\d+)?\s?(x\s?\d+\s?)?(g|gm|kg|ml|l|ltr|litre|pc|pcs|piece|pieces|pack|unit|units|n)\b/i.test(l) && l.length < 30)
      .sort((a, b) => a.length - b.length)[0] || '';
    const junk = /₹|^add$|add to cart|% ?off|mins?$|^\d+$|sold out|out of stock|notify|options?$|^ad$|sponsored|bestseller/i;
    const candidates = lines.filter(l => !junk.test(l) && l !== qty);
    // Prefer the first line mentioning a searched word (the product name, not a tagline like
    // "Traditional dahi with creamy texture"); otherwise the longest line.
    const at = candidates.findIndex(l => words.some(w => l.toLowerCase().includes(w)));
    let name = at >= 0 ? candidates[at]
      : [...candidates].sort((a, b) => b.length - a.length)[0] || img.alt || '';
    // BigBasket puts the brand alone on one line ("Amul") and the product on the next ("Pasteurised Butter"):
    // join them so the name is the whole product.
    const next = (at >= 0 && candidates[at + 1]) || '';
    if (name.split(/\s+/).length <= 2 && words.some(w => next.toLowerCase().includes(w) && !name.toLowerCase().includes(w))) {
      name = `${name} ${next}`;
    }
    // ...also when the product line has no searched word, or is the one found ("Amul" / "Lite Bread Spread" / "4.2" / "11 Ratings").
    const rated = lines.findIndex((l, i) => /^\d(\.\d)?$/.test(l) && /^[\d,]+ ratings?$/i.test(lines[i + 1] || ''));
    if (rated >= 2 && !junk.test(lines[rated - 2]) && [lines[rated - 2], lines[rated - 1]].includes(name)) name = `${lines[rated - 2]} ${lines[rated - 1]}`;
    // Skip products that share no word with the search, and duplicates.
    if (words.length && !words.some(w => name.toLowerCase().includes(w))) continue;
    const key = `${name}|${qty}|${price}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let status = 'available';
    if (/out of stock|sold out|notify me|currently unavailable|unavailable/i.test(text)) status = 'out of stock';
    const link = el.closest('a')?.href || el.querySelector('a')?.href || '';
    out.push({
      name, qty, price, mrp: mrp > price ? mrp : null, status, link,
      image: img.currentSrc || img.src || img.dataset.src || '',
      eta: around(el).innerText.split('\n').map(s => s.trim()).find(l => WHEN.test(l)) || pageWhen(el),
    });
    if (out.length >= max) break;
  }
  return out;
}
