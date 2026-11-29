# Compliance, Privacy and Accuracy Notes

This document is a practical engineering summary, not legal advice. Provider
terms and data-protection rules change. Verify the current terms with the
provider and, before a public launch, have a qualified lawyer or privacy
professional review your deployment.

---

## 1. The EEA / UK / Switzerland problem (read this first)

Google's Gemini API **Additional Terms** restrict how API clients may be made
available to users in the European Economic Area, the United Kingdom and
Switzerland. In substance, if you make an API client available to users in those
countries, you must use **Paid Services** for that client. The free tier is not
sufficient for that use case.

A public NutriScan deployment is exactly that: a backend that acts as an API
client and is made available to users. Spain is in the EEA. **A public deployment
backed by the free Gemini tier is therefore not permitted under those terms**,
even though the app itself is free and open source.

This conflicts with the original "free, no mandatory subscription" goal. It is a
product decision, not a bug that can be coded around. Options:

1. **Use paid Gemini services.** Enable billing on the Google Cloud project,
   keep the key server-side, and accept that the operator pays for usage. The
   app remains free for users; there is no subscription. This is the
   straightforward path for a public launch.
2. **Use Netlify AI Gateway on a plan that provides paid-service backing.**
   Netlify can inject Gemini credentials for eligible plans. Confirm with
   Netlify and Google that the gateway traffic is treated as Paid Services for
   your region. A gateway does not by itself override Google's terms.
3. **Keep the deployment private.** Use it for yourself or a small closed group
   with no public availability, and confirm that this fits the "made available
   to users" wording. Do not assume "private URL" is enough; access control and
   actual user population matter.
4. **Self-hosted, per-user keys.** Each user supplies their own Gemini key and
   runs their own backend. The project does not currently implement this. Even
   then, the person operating the backend may be an API client, so review the
   terms rather than assuming it is exempt.
5. **Use a different provider or a locally hosted vision model.** This avoids
   the Gemini restriction but changes accuracy, cost and hardware requirements.

Do not deploy the free tier publicly in the EEA/UK/CH and describe it as
compliant. Put the chosen option in your own deployment notes.

Official sources to re-check:

- Gemini API Additional Terms: <https://ai.google.dev/gemini-api/terms>
- Gemini API pricing: <https://ai.google.dev/gemini-api/docs/pricing>
- Gemini API rate limits: <https://ai.google.dev/gemini-api/docs/rate-limits>
- Netlify AI Gateway docs: <https://docs.netlify.com/build/ai-gateway/overview/>

---

## 2. Free-tier data use

On the free tier, Google may use submitted content to improve its products, and
human reviewers may read it. Paid-tier handling differs. The backend sends
`store: false`, which opts out of interaction storage where supported, but that
does **not** override abuse monitoring or the free-tier data-use terms.

Practical consequences:

- Do not upload photos containing people, documents, medical information or
  anything you would not want reviewed.
- Do not use the app for clinical, diagnostic or medical purposes.
- Google's terms require users to be at least 18 years old (subject to the
  current terms). The app is not designed for children.
- If you need confidential handling, use a paid tier with appropriate terms and
  a data-processing agreement.

---

## 3. Data flows and GDPR

### What stays on the device

- Meals, notes, goals, compressed meal photos and exported backups are stored in
  the browser's IndexedDB on that device.
- There is no account, no server database, and no cross-device sync.
- Clearing site data, uninstalling the PWA, or using **Borrar todo** deletes the
  local records.
- Users can export a JSON backup and delete individual meals at any time.

### What leaves the device

When the user presses **Analizar**:

1. The compressed photo and optional note are sent over HTTPS to the Netlify
   Function.
2. The function forwards the photo, note and prompt to Google Gemini.
3. The function sends generic English food names and weights (no photo) to USDA
   FoodData Central.
4. The response is returned to the browser. The function does not write the
   photo, meal or result to a database.

When the user searches a food or edits an item, only the text query and weight
are sent to `/api/nutrition` and then to USDA.

### Roles and bases

For a public deployment, the site operator is normally the data controller for
the service; Netlify and Google act as processors/subprocessors for hosting and
AI inference. Depending on your jurisdiction you need:

- a privacy notice describing the flows above, retention and providers;
- a lawful basis (often consent or legitimate interests, depending on context);
- a data-processing agreement with Netlify and Google where required;
- a transfer mechanism for data sent outside the EEA/UK (Google and Netlify
  infrastructure);
- a records-of-processing entry and, if the processing is high-risk, a DPIA;
- a way to handle access/deletion requests. Because data is local, most requests
  are handled by the export/delete controls; provider-side logs may still exist.

### Server-side data

- No application database is used.
- In-memory rate-limit counters include an IP address and are lost when the
  function instance stops. They are not used for analytics.
- Netlify may keep standard access logs (including IP addresses) according to
  its own retention settings. Configure log retention and a privacy notice
  accordingly.
- Do not add analytics or advertising scripts without updating the privacy
  notice and, where required, obtaining consent.

### Children and health data

The app is not intended for children. It must not be marketed as a medical
device, diagnostic tool or clinical nutrition service. Photos of meals can
reveal health-related information (for example, a medically restricted diet), so
treat them as potentially sensitive even though the app only asks for food
photos.

---

## 4. USDA FoodData Central

- USDA FoodData Central data is public domain (CC0) and may be reused.
- Attribution is shown in the UI and is good practice.
- USDA does not receive user identities or photos from this app, only food search
  text and weights.
- USDA values are reference values per 100 g, scaled to estimated edible weight.
  They are not a measurement of the specific plate photographed.
- Some records lack micronutrients. The app displays `—` for a nutrient that no
  usable item reported, instead of implying zero.
- Data can lag behind product reformulations and may not represent homemade or
  regional recipes.

Links:

- <https://fdc.nal.usda.gov/>
- <https://fdc.nal.usda.gov/api-key-signup.html>
- <https://www.nal.usda.gov/food-nutrition/fooddata-central>

---

## 5. Accuracy and health disclaimers

Keep these statements in the UI and in any public description:

- Results are **estimates**, not exact measurements.
- Portion size from a single photo is uncertain.
- Hidden oils, sauces, toppings and cooking methods may be missed.
- USDA values are generic references and may not match the exact food eaten.
- The app does not diagnose, treat or prevent disease and is not a substitute for
  a dietitian, nutritionist or doctor.
- Users with allergies should not rely on the app to detect allergens. The app
  does not perform allergen analysis.

The UI already labels confidence, supports editing, and shows the USDA reference
description for each matched item. Preserve those affordances.

---

## 6. Security posture

Implemented:

- API keys exist only in Netlify Function environment variables.
- The frontend calls same-origin `/api/*` routes; no key is embedded in HTML,
  JavaScript or the manifest.
- Analyze requests are same-origin checked (`Origin`/`Referer` when present).
- Images are validated by declared MIME, magic bytes and size (4 MB raw image,
  5.5 MB JSON body). HEIC/HEIF are accepted only when the bytes match.
- The model is instructed to return bounded structured data; the server clamps
  item count, grams, text lengths and enums.
- JSON bodies are size-limited and parsed defensively.
- Best-effort per-IP rate limiting exists for analyze and nutrition endpoints.
- Security headers include CSP, HSTS, `nosniff`, frame denial, a restrictive
  `Permissions-Policy` and a same-origin opener policy.
- The service worker never caches API responses.

Not implemented, and worth adding before high-traffic public use:

- Global/distributed rate limiting and abuse detection.
- Authentication or invite-only access.
- Virus scanning of uploaded images (images are decoded and validated, not
  scanned).
- A formal incident-response and key-rotation runbook.
- Uptime monitoring and provider-quota alerts.
- A cookie/consent banner (there are currently no cookies or trackers, so one is
  not needed unless you add them).

Rotate keys immediately if one is exposed. Because there is no server-side
storage, rotating `GEMINI_API_KEY` and `USDA_API_KEY` does not affect user data.

---

## 7. Open-source licensing

- Project code: MIT (see `LICENSE`).
- USDA data: public domain (CC0).
- Gemini/Google names and marks belong to Google LLC. The project is not
  affiliated with or endorsed by Google.
- Do not add dependencies or assets with incompatible licenses without updating
  the notices.

---

## 8. Launch checklist

- [ ] Choose a Gemini service tier that matches your users' region (paid tier for
      EEA/UK/CH public availability).
- [ ] Confirm Google and Netlify terms, quotas and data-processing terms.
- [ ] Publish a privacy notice covering photos, Gemini, USDA, Netlify logs and
      local storage.
- [ ] State clearly that results are estimates and not medical advice.
- [ ] Set a real `USDA_API_KEY`; do not ship `DEMO_KEY` to public traffic.
- [ ] Add provider quota alerts and a key-rotation procedure.
- [ ] Test export/delete and document how users can remove their data.
- [ ] Decide whether the app is 18+ or has an age gate.
- [ ] Consider invite-only access if you are not ready for public traffic.
- [ ] Re-check this document against current provider terms before launch.
