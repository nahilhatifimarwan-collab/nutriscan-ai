# NutriScan AI

A private, installable food diary PWA. Photograph a meal, let a vision model
identify the components, and get editable nutrition estimates backed by USDA
FoodData Central. The UI is Spanish, mobile-first, and built around a dark
"liquid glass" style.

> **Estimates, not measurements.** Vision models misjudge portions, and USDA
> records vary in completeness. Values are orientation only and are never
> medical advice.

---

## Status

Verified locally on Windows with Node 22:

- 35 automated tests for HTTP helpers, image validation, Gemini parsing,
  USDA matching/scaling and analysis aggregation.
- End-to-end UI flow with `npm run dev:mock`: gallery upload, mock analysis,
  USDA lookup, gram edits, save to IndexedDB, home totals, history search and
  filters, detail/edit/delete, goals, export, merge import, replace import and
  cascading image deletion.
- Service worker registration and offline shell were exercised in Chromium.

Not verified in this checkout:

- A live Gemini request (no `GEMINI_API_KEY` was available).
- A public Netlify deployment (no Netlify/GitHub credentials were available).

Both are configuration steps rather than code paths; see
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md). Read
[`docs/COMPLIANCE.md`](docs/COMPLIANCE.md) before making the app public,
especially if you or your users are in the EEA, UK or Switzerland.

---

## Features

- **Camera or gallery capture**, with client-side JPEG compression (max 1280 px)
  to keep uploads small.
- **Vision analysis on the server.** The Gemini key never reaches the browser.
- **USDA enrichment per item** with a transparent `matched` / `unavailable`
  status. Missing micronutrients are shown as `—`, not as zero.
- **Editable review screen**: rename foods, change grams, re-run the USDA lookup
  for an item, add a manual item, or remove one.
- **Daily dashboard** with a calorie ring, macro goals and today's meals.
- **History** with today / 7 days / 30 days / all ranges, text search, grouped
  days, and a detail sheet with edit and cascading delete.
- **Local-first storage** in IndexedDB (meals + compressed photos). No accounts,
  no cloud sync, no cross-device history.
- **Export / merge import / replace restore**, including photos, as a single
  JSON file.
- **Goals** for calories, protein, carbs and fat.
- **PWA install** on Android/Chrome and iPhone/Safari, offline app shell, and an
  offline banner.
- **Health endpoint** that reports only configuration booleans and the model
  name, never secrets.
- **Mock mode** for UI development without a Gemini key (`npm run dev:mock`).

---

## Architecture

```
iPhone / Android browser
  │  static PWA (HTML, CSS, ES modules)
  │  IndexedDB: meals, images, goals
  │
  ├── POST /api/analyze ─────► Netlify Function
  │                              ├─ validate image bytes (magic numbers, 4 MB)
  │                              ├─ Gemini Interactions API (server key)
  │                              ├─ USDA FoodData Central lookup per item
  │                              └─ returns editable items + totals
  │
  ├── POST /api/nutrition ───► Netlify Function ──► USDA FoodData Central
  │
  └── GET  /api/health ──────► Netlify Function (configuration only)
```

- `public/` is the publish directory. It contains no secrets.
- `netlify/functions/` holds the API. `GEMINI_API_KEY` and `USDA_API_KEY` are
  read from the function environment.
- The frontend never asks for or stores provider keys.

### Why a backend?

Putting a Gemini key in a PWA would expose it to every visitor. The backend also
validates image type/size, enforces a best-effort rate limit, keeps prompts and
structured-output instructions consistent, and adds the USDA data layer.

---

## Quick start (local, no keys)

Requirements: Node.js 20 or newer. There are no runtime npm dependencies.

```bash
cd nutriscan
npm run dev:mock
# open http://localhost:8788
```

`dev:mock` serves the real PWA and API routes, replaces only the Gemini call
with a fixed four-item meal, and still performs real USDA lookups. The USDA
`DEMO_KEY` is rate limited (roughly 30 requests/hour and 50/day per IP), so a
four-item analysis can exhaust it quickly during repeated testing.

### Real analysis locally

1. Copy `.env.example` to `.env`.
2. Add a Gemini API key from <https://aistudio.google.com/apikey>.
3. Optionally add a free USDA key from
   <https://fdc.nal.usda.gov/api-key-signup.html>.
4. Run `npm run dev` (not `dev:mock`).

`scripts/dev.mjs` loads `.env` with Node's `process.loadEnvFile`, so no dotenv
package is needed.

---

## Environment variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | Yes for real analysis | — | Server-side Gemini key. |
| `GEMINI_MODEL` | No | `gemini-3.5-flash-lite` | Vision-capable model with structured output. |
| `GEMINI_API_REVISION` | No | `2026-05-20` | `Api-Revision` header for the Interactions API. |
| `GEMINI_USE_GATEWAY` | No | `false` | Use Netlify AI Gateway when `GOOGLE_GEMINI_BASE_URL` is injected. |
| `GEMINI_BASE_URL` | No | Google endpoint | Override the API base (self-hosting/proxy). |
| `USDA_API_KEY` | Strongly recommended | `DEMO_KEY` | USDA FoodData Central key. |
| `ANALYZE_RATE_LIMIT` | No | `15` | Analyze requests per IP per window, per function instance. |
| `ANALYZE_RATE_WINDOW_MS` | No | `600000` | Analyze window in milliseconds. |
| `PORT` | No | `8788` | Local dev server port. |

Never commit `.env`. The repository ignores it.

---

## Tests

```bash
npm test
```

The suite uses Node's built-in test runner, so there is nothing to install.
It covers:

- totals, rescaling, import normalization and missing-nutrient handling;
- Gemini response extraction and schema normalization;
- USDA search-result ranking, nutrient mapping and scaling;
- HTTP helpers, image MIME/magic-byte validation;
- analysis aggregation.

Tests do not call the real Gemini or USDA APIs.

---

## Project layout

```
nutriscan/
├── public/                 # static PWA (publish directory)
│   ├── index.html          # app shell and all views
│   ├── assets/app.css      # liquid-glass design system
│   ├── assets/app.js       # routing, state, home/history/modal
│   ├── assets/scanner.js   # capture, compress, analyze, review, save
│   ├── assets/settings.js  # goals, backup, status, install
│   ├── assets/db.js        # IndexedDB schema and helpers
│   ├── assets/core.js      # nutrition math and import helpers
│   ├── assets/render.js    # HTML templates
│   ├── manifest.webmanifest
│   ├── sw.js               # offline shell; never caches /api/
│   └── icons/
├── netlify/functions/
│   ├── analyze.mjs
│   ├── nutrition.mjs
│   ├── health.mjs
│   └── lib/                # config, http, gemini, usda, image, rate limit
├── scripts/dev.mjs         # local server (real or mock AI)
├── scripts/make-icons.ps1  # regenerates PNG icons from inline SVG
├── tests/
├── docs/
├── legacy/                 # preserved v1 single-file app
├── netlify.toml
└── .env.example
```

---

## Data and privacy

- Meals, photos and goals live in the browser's IndexedDB on that device only.
  Clearing site data or uninstalling the PWA deletes them.
- A photo is sent to the backend only when you press **Analizar**. The function
  forwards it to Gemini and does not persist it. USDA receives only the generic
  English food query and weight, not the photo.
- There are no accounts, analytics or advertising trackers in the app.
- Exports are generated in the browser and downloaded directly; they are not
  uploaded anywhere.
- The backend keeps no database. Rate limiting is in memory per warm function
  instance.
- See [`docs/COMPLIANCE.md`](docs/COMPLIANCE.md) for provider terms, the
  EEA/UK/CH paid-service requirement, age limits and GDPR considerations.

---

## Accuracy and limits

- Portion estimation from a single photo is inherently approximate. The UI
  labels confidence and encourages correction.
- USDA records differ in coverage. When a nutrient is absent, totals show `—`
  and that nutrient is excluded from the sum.
- Oils, sauces and hidden ingredients are frequently underestimated.
- Food matching uses generic English names. Branded or regional dishes may not
  match well; the UI lets you re-run the lookup.
- Barcode scanning, accounts, cloud sync and medical targets are out of scope.
- Rate limiting is best-effort and not a substitute for a WAF or provider-side
  quotas.

---

## Deployment

See [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) for Netlify, Gemini AI Gateway,
USDA keys, HTTPS, PWA verification and troubleshooting.

## License

MIT. See [`LICENSE`](LICENSE).

USDA FoodData Central data is public domain (CC0). Attribution is appreciated.
Gemini and Google are trademarks of Google LLC; this project is not affiliated
with or endorsed by Google or the USDA.
