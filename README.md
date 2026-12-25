# QC Price Search

Compares grocery prices across Blinkit, Zepto, Instamart, Flipkart Minutes, Amazon Now, JioMart and BigBasket from one
search box, for your own address and with your own accounts. Runs on your PC (Windows 10 or 11, with Google Chrome).

## Install

1. Open PowerShell and paste:

   ```powershell
   irm https://raw.githubusercontent.com/mustando/qc-price-search/main/install.ps1 | iex
   ```

   It installs Node.js if you don't have it, puts the tool in `QC-Price-Search` in your user folder, and adds a desktop icon.
2. Add the Instamart extension to your normal Chrome, in its first profile (Chrome only lets you do this by hand). Open
   `chrome://extensions`, turn on **Developer mode**, press **Load unpacked** and choose the `chrome-extension` folder the
   installer shows you. In that same Chrome, sign in to Instamart on swiggy.com and set your address.
   Keep **Developer mode** on: with it off, Chrome switches the extension off when it updates itself.
3. Double-click **QC Price Search** on the desktop. The first time it asks for your area and address, then opens the apps in
   a Chrome window of its own: sign in to each, set your delivery location, and close that window.

Add your cards under "My cards & offers" on the search page, so cashback and card offers are counted.

## Use

- The bar at the top of every page says whether the tool is ready for you or still working, and how far it is.
- Type one item, or several separated by commas. `x3` after an item means three of it.
- The results page shows every app's price, cheapest first. Wrong product? Pick the right one with the button under it.
- 🚚 is when the app said it would deliver, at the time of the search. Red means more than an hour, or that the app is closed.
- Change the list at the top of the results page: add, edit or remove items, or press − and + for how many. Only new or
  edited items are searched; in a cart you ticked, only the items you added, removed or changed are touched.
- An app's page didn't load, or it found nothing? Open **Re-search in any app** under your list and press **Retry** next to it. Only that app is searched again.
- Before anything is in a cart, the cheapest app is an estimate from the delivery fees and offers the tool remembers from your
  earlier carts. Offers it hasn't seen for a week are forgotten.
- Tick **Add to cart** on the apps you want. The tool **empties that app's cart first**, adds your items and reads the real
  delivery fees and offers. Tick several and your items stay only in the cheapest one.
- When two apps together cost less than one, the page says so. One button **empties both carts** and puts each item in the right
  one.
- **Your final cart** starts as the cheapest app. Choose any product from any app for each item and the total, with fees and
  offers, is worked out again. One button then puts each app's share in its cart, and later changes there follow by themselves.
- It never places an order or pays. You check the cart and pay in the app yourself.
- Done? Close the search or results page: the tool then closes its PowerShell window and its own Chrome window too. That
  Chrome window stays open if the tool put your items in a cart there, or if you are on a checkout or payment page in it.

## On your phone

Your PC still does the searching and fills the carts; your phone shows the pages, from anywhere, through
[Tailscale](https://tailscale.com) (free for personal use). Only your own devices can reach it, and a PIN guards it too.

1. Install Tailscale on the PC and on your phone, and sign in to both with the same account.
2. On the PC, right-click `Phone-Setup.ps1` in the tool's folder and choose **Run with PowerShell**. Choose a PIN. The first
   time, Tailscale may show a link to allow HTTPS: open it, allow it, and run `Phone-Setup.ps1` again.
3. On your phone, with Tailscale on, open the address it shows (`https://<your-pc>.<name>.ts.net`), enter the PIN, and add it to
   your home screen from Chrome's menu.

The PC must be on and signed in (locked is fine, asleep is not) with Chrome open, because Instamart is read through it.
Product links open on your phone. Run `Phone-Setup.ps1` again to change the PIN, which signs out every phone.

Each PC runs its own copy of the tool, and a phone reaches a PC only through Tailscale. Nothing is shared between PCs: not
sign-ins, carts, cards, address or PIN.

**A second PC of your own.** It updates itself, so `Phone-Setup.ps1` is already there. Install Tailscale on it with the same
account, run `Phone-Setup.ps1` (its PIN can be different) and it gets its own address, named after that PC. Your phone can
open either one; each searches with its own sign-ins and fills its own carts.

**Someone else, on their own PC and phone.**

1. Install the tool as in [Install](#install): the one-line command, the Instamart extension, and the first run where they set
   their own area and address and sign in to each app. They add their own cards on the search page.
2. Make their **own** Tailscale account (free), install Tailscale on their PC and phone, and sign in to both with it.
3. Run `Phone-Setup.ps1` on their PC and choose their own PIN. They get an address on their own Tailscale network.

Their phone reaches only their PC, and yours only yours. Don't add other people's devices to your Tailscale account: they
could then reach your PC's page, with only the PIN in the way.

## Updates

The desktop icon looks for a newer version each time it starts and installs it. The Instamart extension then updates itself
when your next search starts. (Is yours older than 2.9? Press Reload on it in `chrome://extensions` once; from then on it does.)

## What stays on your PC

Your area and address (`settings.json`), cards (`wallet.json`), sign-ins (`chrome-profile`), and past searches and prices.
None of it is sent anywhere by this tool or part of this repository.

## Uninstall

Remove the extension in `chrome://extensions`, then delete the desktop icon, the `QC-Price-Search` folder and `.qc-chrome`
(both in your user folder). If you set up the phone: delete **QC Price Search phone helper** from your Startup folder
(`shell:startup`) and run `tailscale serve reset`.

---

A personal project, not connected to any of these apps. Their pages change, which can break it; each app's own terms apply to
how you use it.
