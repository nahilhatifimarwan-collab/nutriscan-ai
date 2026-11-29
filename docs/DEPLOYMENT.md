# Deployment Guide

This project is a static PWA plus three Netlify Functions. You need a Netlify
account and a Gemini API key. A USDA key is strongly recommended but optional
for trying the demo.

> Before a public launch, read [`COMPLIANCE.md`](COMPLIANCE.md). Google's Gemini
> terms require **Paid Services** when an API client is made available to users
> in the EEA, UK or Switzerland; the free Gemini tier is not sufficient for a
> public backend there.

---

## 1. Prerequisites

- Node.js 20+ (Node 22 is used in CI/build).
- A Git repository (GitHub, GitLab or Bitbucket) **or** the Netlify CLI.
- A Gemini API key: <https://aistudio.google.com/apikey>.
- Recommended: a free USDA FoodData Central key:
  <https://fdc.nal.usda.gov/api-key-signup.html>.
  Without it the backend falls back to `DEMO_KEY`, which is limited to roughly
  30 requests/hour and 50/day per IP.

There are no npm runtime dependencies, so there is no install/build step for the
frontend.

---

## 2. Local check before deploying

```bash
cd nutriscan
npm test
npm run dev:mock      # UI without a Gemini key; real USDA lookups
```

With a key in `.env`:

```bash
npm run dev
```

Open <http://localhost:8788>, analyze a meal, save it, export a backup, reload,
and confirm the meal survives. Check the browser console for errors.

---

## 3. Netlify configuration

The repository already contains `netlify.toml`:

- publish directory: `public`
- functions directory: `netlify/functions`
- Node 22
- esbuild bundler
- `/api/*` → `/.netlify/functions/:splat`
- SPA fallback to `/index.html`
- security headers and a no-cache rule for `sw.js`

You normally do not need to change the build settings in the Netlify UI.

### Environment variables

Set these in **Site configuration → Environment variables** (not in
`netlify.toml`; `netlify.toml` environment values are not available at function
runtime).

| Variable | Value |
| --- | --- |
| `GEMINI_API_KEY` | Your Gemini key. Mark it **secret**. |
| `USDA_API_KEY` | Your USDA key. Mark it **secret**. |
| `GEMINI_MODEL` | Optional. Default `gemini-3.5-flash-lite`. |
| `GEMINI_USE_GATEWAY` | Set `true` only when using Netlify AI Gateway. |
| `ANALYZE_RATE_LIMIT` | Optional. Default `15`. |
| `ANALYZE_RATE_WINDOW_MS` | Optional. Default `600000`. |

Do not prefix these with `VITE_`, `NEXT_PUBLIC_` or similar. They must remain
server-only. The static frontend has no access to them.

### Deploy from Git

1. Push the `nutriscan` folder to a repository.
2. In Netlify: **Add new site → Import an existing project**.
3. Pick the repository.
4. Confirm:
   - Build command: *(empty)*
   - Publish directory: `public`
   - Functions directory: `netlify/functions` (from `netlify.toml`)
5. Add the environment variables above.
6. Deploy.
7. Open the site, then **Deploys → Trigger deploy → Clear cache and deploy site**
   after changing environment variables.

### Deploy with the Netlify CLI

```bash
npm install -g netlify-cli
netlify login
cd nutriscan
netlify init
netlify env:set GEMINI_API_KEY "your-key" --secret
netlify env:set USDA_API_KEY "your-key" --secret
netlify deploy --build --prod
```

If you use a monorepo, set the base directory to `nutriscan` in Netlify or run
the CLI from this folder.

---

## 4. Gemini options

### Option A — your own Gemini API key (direct)

- Create a key in Google AI Studio.
- Set `GEMINI_API_KEY`.
- Leave `GEMINI_USE_GATEWAY` unset/false.
- The function calls
  `https://generativelanguage.googleapis.com/v1beta/interactions`.

The app sends a compressed image plus a short prompt. The current backend caps
the raw image at 4 MB and the JSON request at 5.5 MB, below Netlify's buffered
function payload limit.

### Option B — Netlify AI Gateway

Netlify can inject Gemini credentials and a gateway base URL into functions on
eligible plans. This avoids storing your own Gemini key in Netlify.

1. Make one production deploy so the gateway can activate.
2. In Netlify, enable/confirm AI Gateway for the site.
3. Set `GEMINI_USE_GATEWAY=true`.
4. Redeploy.

When the gateway injects `GOOGLE_GEMINI_BASE_URL`, the function uses that base
instead of Google's public endpoint. If you set your own `GEMINI_API_KEY`, keep
`GEMINI_USE_GATEWAY` unset to avoid mixing credentials.

Gateway availability, pricing, and rate limits change. Check the current Netlify
docs and your plan before relying on it. A gateway request still ultimately uses
Gemini, so Google's terms and the EEA/UK/CH restriction still apply.

### Model choice

`gemini-3.5-flash-lite` is the default because it accepts images, supports
structured JSON output, has a free tier, and is inexpensive for this workload.
Confirm the model is still available in your account and region. You can switch
with `GEMINI_MODEL`, but the model must support image input and structured
output.

### Quotas

Gemini free-tier quotas and data-use terms are not the same as paid-tier terms.
They can change without notice. Check:

- <https://ai.google.dev/gemini-api/docs/rate-limits>
- <https://ai.google.dev/gemini-api/terms>

The app sets `store: false` in the request. This opts out of interaction storage
where the API supports it, but it does not override provider abuse monitoring or
the free-tier data-use terms.

---

## 5. USDA FoodData Central

- Register a key (free): <https://fdc.nal.usda.gov/api-key-signup.html>.
- A registered key is currently limited to about 1,000 requests/hour.
- `DEMO_KEY` is shared and heavily limited; do not use it for real traffic.
- The backend requests `Foundation`, `SR Legacy` and `Survey (FNDDS)` records and
  caches search results in memory for one hour per warm instance.
- Each analyzed item normally costs one search request. A full detail request is
  made only when the search result lacks core macros.
- USDA data is public domain (CC0). Attribution to USDA FoodData Central is
  included in the UI.

If USDA is rate-limited, the analysis still succeeds: affected items are marked
`unavailable`, are excluded from totals, and the UI offers a retry with a more
generic English name.

---

## 6. HTTPS, domain and PWA install

Netlify serves every site over HTTPS on `*.netlify.app`. A custom domain is
optional; Netlify provisions a certificate automatically.

To verify installability after deployment:

1. Open the site in Chrome/Edge.
2. DevTools → **Application → Manifest**: name, icons and start URL should load.
3. **Application → Service Workers**: `sw.js` should be activated.
4. Chrome address bar or Lighthouse should offer **Install**.
5. On Android, use the browser menu or the in-app install button.
6. On iPhone/iPad, open the site in **Safari**, tap **Share → Add to Home
   Screen**. iOS does not show an automatic install prompt.

The service worker caches only the app shell and static assets. It never caches
`/api/` responses, so analyses always require a network connection. Without a
network the app still opens, and saved meals/history remain available.

PWA installation requires HTTPS (or localhost). Opening `index.html` from the
filesystem will not register the service worker.

---

## 7. Post-deploy smoke test

```bash
curl https://your-site.netlify.app/api/health
```

Expected shape:

```json
{
  "ok": true,
  "services": {
    "gemini": { "configured": true, "model": "gemini-3.5-flash-lite", "gateway": false },
    "usda": { "configured": true, "demoKey": false }
  },
  "checkedAt": "..."
}
```

The endpoint returns booleans and model names only, never keys.

Then, in the UI:

1. Analyze a clear food photo. Confirm items appear with confidence labels.
2. Edit a weight and confirm calories/macros rescale.
3. Re-run a USDA lookup with a generic English name.
4. Save the meal and confirm it appears on Home and in History.
5. Edit and delete it from History; confirm the photo is deleted too.
6. Export a backup, inspect the JSON, then import it with **merge** and
   **replace**.
7. Turn on airplane mode and reload: the app shell should open and history
   should remain visible.

---

## 8. Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `gemini_not_configured` | Key missing in function env | Add `GEMINI_API_KEY`, redeploy with cache cleared. |
| Gemini 401/403 | Invalid key, API not enabled, or region restriction | Check AI Studio key and project; verify billing/terms for your region. |
| Gemini 429 | Provider quota exceeded | Wait, raise quota, or use the gateway/paid tier. |
| USDA 429 / `usda_rate_limited` | `DEMO_KEY` or registered key limit | Add/rotate a registered `USDA_API_KEY`; retry later. |
| Every item `unavailable` | USDA blocked or query too specific | Check health endpoint; retry with generic English names like `grilled chicken breast`. |
| `request_too_large` / 413 | Image too large | The client compresses to 1280 px; check that compression still runs and the JSON stays under 5.5 MB. |
| Function timeout | Very slow provider/USDA responses | Retry; the function is capped by Netlify's synchronous limit (currently 60 s). |
| PWA not installable | Not HTTPS, stale service worker, or icons missing | Serve over HTTPS; hard-reload; check Manifest/SW in DevTools. |
| Stale UI after deploy | Old service worker cache | Change `VERSION` in `public/sw.js` when changing the shell, or unregister the SW in DevTools. |
| Health says Gemini not configured but analysis works | Using mock mode locally | `npm run dev:mock` intentionally skips Gemini. |

Netlify Functions are stateless and can scale horizontally. The in-memory rate
limiter is per warm instance, not global. For public traffic, configure provider
quotas/alerts and, if needed, put a real rate limiter in front (Netlify Edge
Functions with a shared store, or another gateway).

---

## 9. Rollback and updates

- Netlify keeps every deploy: **Deploys → select a previous deploy → Publish
  deploy**.
- Increment `VERSION` in `public/sw.js` when shell assets change so clients
  replace the cached copy.
- Environment variable changes require a new deploy/redeploy to take effect.
- Back up user data before changing storage schemas. The export format currently
  uses `version: 2`.

---

## 10. What this deployment does not include

- User accounts, authentication, cloud sync or multi-device history.
- A database or server-side storage of meals/photos.
- Barcode scanning or branded-food database coverage.
- Global rate limiting, WAF rules or abuse detection.
- Medical or clinical use.

Those are deliberate scope choices, not hidden features.
