// Relays between the Instamart page and the QC tool on this PC (a web page can't reach 127.0.0.1 itself).
const TOOL = 'http://127.0.0.1:9334';

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.type === 'close') { chrome.tabs.remove(sender.tab.id).catch(() => {}); return; } // a cart step's tab, opened by the tool
  const request = msg.type === 'next' ? fetch(`${TOOL}/next`).then(open)
    : msg.type === 'status'
    ? fetch(`${TOOL}/status`)
    : fetch(`${TOOL}/instamart`, { method: 'POST', body: JSON.stringify(msg.body || { products: msg.products }) });
  request.then(r => r.json()).then(reply, () => {
    reply(null); // tool not running
    // it stopped (you closed its page) while its small window was open: that window goes too
    if (last && sender.tab && sender.tab.windowId === last) { chrome.windows.remove(last).catch(() => {}); last = null; }
  });
  return true; // reply asynchronously
});

// Opens the page the tool asks for without leaving your tab: Instamart draws nothing in a tab that is out of view, so it
// gets a small window in the corner that doesn't take the focus; a finished cart just goes in a tab behind yours.
let last; // closed when the next one opens, in case it got stuck
async function open(response) {
  const { url, tab } = await response.clone().json();
  if (!url) return response;
  if (last) chrome.windows.remove(last).catch(() => {});
  last = null;
  if (tab) { await chrome.tabs.create({ url, active: false }); return response; }
  const size = { url, type: 'popup', focused: false, width: 500, height: 380 };
  const you = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  const corner = you ? { left: Math.max(0, you.left), top: Math.max(0, you.top + you.height - size.height) } : {};
  last = (await chrome.windows.create({ ...size, ...corner }).catch(() => chrome.windows.create(size))).id;
  return response;
}
