// Relays between the Instamart page and the QC tool on this PC (a web page can't reach 127.0.0.1 itself).
const TOOL = 'http://127.0.0.1:9334';

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.type === 'close') { chrome.tabs.remove(sender.tab.id).catch(() => {}); return; } // a cart step's tab, opened by the tool
  const request = msg.type === 'next' ? next(msg.first)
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

// Asks the tool for a page to open. When the results page has just opened (`first`), it first looks whether the tool's update
// has put a newer version in this extension's folder: Chrome goes on with the old one until the extension restarts. That page
// loads itself again every 2 seconds while searching, and so finds the new version. Raise the version with every change here.
async function next(first) {
  if (first && await outdated()) return chrome.runtime.reload();
  return open(await fetch(`${TOOL}/next`));
}
const outdated = () => fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' }).then(r => r.json())
  .then(m => m.version !== chrome.runtime.getManifest().version, () => false);
// Files that changed while Chrome was closed: it then starts with the new page scripts but its old copy of this file, and calls
// that the new version. So the extension restarts once whenever Chrome starts (a restart is not a start: it does not repeat).
chrome.runtime.onStartup.addListener(() => chrome.runtime.reload());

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
