// Runs on the tool's own results page: keeps asking the tool whether there is an Instamart page to open.
(async () => {
  for (;;) if (!await chrome.runtime.sendMessage({ type: 'next' })) await new Promise(r => setTimeout(r, 1000)); // null: no search running
})();
