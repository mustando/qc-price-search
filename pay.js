// Pricing shared by the tool (which cart to keep) and the results page (the "what you'd pay" table).
// An offer fits a card when the card's name has the offer's bank and, if the offer names one, the card type matches.
function fits(card, o) {
  return (!o.bank || (!!card && card.name.toLowerCase().includes(o.bank.toLowerCase())))
    && (!o.cardType || (!!card && (card.type || 'credit') === o.cardType));
}
// Names an offer in wallet.used, the one-time offers you have already used. Its minimum is part of the name, so offers that
// differ only there are told apart. A mark made before that (the name without its last part) still counts.
function offerKey(o) { return [o.app, o.bank, o.cardType, o.kind, o.value, o.max, o.min || 0].join('|'); }
function usedKeys(key) { return [key, key.replace(/\|[^|]*$/, '')]; }
function usedOn(used, o) { return usedKeys(offerKey(o)).map(k => (used || {})[k]).find(Boolean); }
// What tells two carts apart: the products, their prices and how many of each.
function cartOf(items) { return JSON.stringify((items || []).map(i => [i.name, i.price, i.count])); }
function offerValue(o, items) {
  return Math.min(items, o.kind === 'pct' ? Math.min(items * o.value / 100, o.max || Infinity) : o.value);
}
// The cheapest way to pay for a cart of `items` rupees plus `fees` (delivery, handling, small cart).
// Per card: the best coupon or bank offer unlocked at this cart value (both, where the app allows combining them),
// then the app's own cashback (e.g. Amazon's ₹50 above ₹499), then the card's cashback on what you pay.
function payBest(app, items, fees, wallet, stack) {
  const offers = wallet.offers.filter(o => (o.app === app || o.app === 'Any') && !usedOn(wallet.used, o));
  const biggest = list => list.reduce((a, o) => (!a || offerValue(o, items) > offerValue(a, items) ? o : a), null);
  const worth = o => (o ? offerValue(o, items) : 0);
  const ways = [null].concat(wallet.cards).map(card => {
    const usable = offers.filter(o => items >= (o.min || 0) && items <= (o.most || Infinity) && fits(card, o));
    const coupon = biggest(usable.filter(o => !o.promo && !o.bank && !o.cardType));
    const bank = biggest(usable.filter(o => !o.promo && (o.bank || o.cardType)));
    const promo = biggest(usable.filter(o => o.promo));
    const used = (stack ? [coupon, bank] : [worth(bank) > worth(coupon) ? bank : coupon]).filter(Boolean);
    const off = Math.min(items, used.reduce((s, o) => s + worth(o), 0));
    const now = items + fees - off;
    const rate = card ? (card.special && card.special.app === app && card.special.rate ? +card.special.rate : +card.rate || 0) : 0;
    const back = now * rate / 100, promoBack = worth(promo);
    return { card, used, promo, off, now, rate, back, promoBack, net: now - back - promoBack };
  });
  const best = ways.reduce((a, w) => (w.net < a.net - 0.001 ? w : a));
  // the nearest offer still out of reach that would beat what you get now
  const next = offers.filter(o => (o.min || 0) > items && wallet.cards.concat([null]).some(c => fits(c, o)))
    .map(o => ({ o, more: o.min - items, save: offerValue(o, o.min) }))
    .filter(x => x.save > (x.o.promo ? best.promoBack : best.off)).sort((a, b) => a.more - b.more)[0];
  return { ...best, items, fees, next };
}