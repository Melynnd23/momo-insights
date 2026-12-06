# MoMo Insights (Android + iOS)

A mobile-friendly app that analyzes MoMo (mobile money) SMS alerts and prepares an income & expenditure report.

This project is built as a **cross-platform web app / PWA** (works on Android and iOS). It runs locally in the browser and can be installed to the home screen.

## What it includes

- **SMS analyzer**: paste one or more MoMo SMS alerts and extract key fields
  - Type: income or expenditure
  - Amount, currency, fee/levy, balance
  - Date/time, transaction/reference ID
  - Counterparty (sender/recipient/merchant)
  - Category (transfer, cash in/out, airtime/data, bills, merchant, salary, etc.)
- **Learning from corrections**: when you correct a transaction’s type/category/counterparty, the app saves a rule and applies it to future similar messages.
- **Transactions view**: search, filter, edit/correct, delete.
- **Report**: totals (income, expenditure, fees, net), category/source breakdown, notes, copy/export as `.txt`.
- **Privacy**: data is stored locally on the device (browser `localStorage`). No SMS content is uploaded.

## Run it (quickest)

1. Open `index.html` in a browser (double-click it).
2. Go to **Analyze** and paste MoMo SMS messages.
3. Click **Analyze & save** (or use **Load sample messages**).

## Install on Android / iOS (PWA)

For install/offline support, the app should be served over **HTTPS** (or `localhost`) because service workers don’t run from `file://`.

1. Host this folder on any static host (GitHub Pages, Netlify, Vercel, Firebase Hosting, etc.).
2. Open the hosted URL on your phone.
3. **Android (Chrome)**: menu → **Add to Home screen** / **Install app**.
4. **iOS (Safari)**: Share → **Add to Home Screen**.

Once installed, it opens like an app and works offline for the core UI.

## Important platform limitation (SMS reading)

- **iOS:** Apple does not allow third-party apps to read the SMS inbox. Messages must be pasted/shared into the app.
- **Android:** Automatic SMS reading is possible only in a native Android app and requires SMS permissions (and Google Play policy compliance). It is not available to a plain web/PWA.

For a cross-platform Android+iOS release, the reliable flow is: **paste/share/import SMS text** (this app supports paste; import can be added).

## “Training” / how it learns

The analyzer uses a rule-based parser for common MoMo SMS formats plus **feedback learning**:
- Built-in rules detect keywords/patterns (received/paid/sent/cash in/out/fees/balance/ref/date).
- Your corrections are saved as local rules (e.g., a specific counterparty → category/type).
- Future messages matching those rules are auto-classified.

This is not a cloud ML model. For a true ML classifier, you would collect labeled SMS examples (redacted), train/evaluate a model, and ship it with the app.

## Native Android+iOS packaging (next step)

To ship to the App Store / Play Store, wrap this same web app with a native shell:

- **Capacitor (recommended for this codebase):** create a Capacitor project, copy these files into `www/`, add Android/iOS platforms, and build with Android Studio / Xcode.
- **Flutter/React Native:** rebuild the UI natively and reuse the parsing logic (the parsing rules in `app.js` can be ported).

If you want automatic SMS ingestion on Android, add a native SMS-read plugin (Android-only) and keep manual paste as the iOS fallback.

## Files

- `index.html` — app UI
- `styles.css` — styles
- `app.js` — SMS parsing, learning rules, storage, report
- `manifest.webmanifest` — PWA manifest
- `sw.js` — offline cache (service worker)
- `icon-192.png`, `icon-512.png`, `apple-touch-icon.png` — app icons
