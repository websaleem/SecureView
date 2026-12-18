# SecureView

## Overview

SecureView is a Chrome Extension (Manifest V3) that gives you a clear picture of how you spend your time online. It tracks active browsing time per site, automatically categorizes every domain into one of many categories (Technology, Entertainment, Productivity, and more), and surfaces the data through a clean popup UI. The popup has a **Today / 7 days** toggle: today gives you the live picture, while the 7-day view aggregates the last week and shows a per-day breakdown so you can see how your time shifted across days. For sites it cannot classify by rule, it falls back to a cloud classifier — Amazon Bedrock, reached through a serverless AWS pipeline. Categorization is not local: the extension ships no API key or shared secret of any kind, because the request is signed at the CloudFront edge where the browser never sees the credential. Only the site's hostname and the page title are sent for categorization — never the URL, so paths, query strings and fragments (where search terms, auth tokens and session ids sit) never leave the device. Excluded sites are never sent at all, and neither are intranet or local hosts (localhost, IP addresses, single-label names, `.local`/`.internal`/`.corp` and similar), which are categorized on-device only. Categorization happens immediately when a page loads, driven by the content script. The popup updates live as soon as a category is written to storage. Optionally, a daily or weekly summary can be emailed to an address you enter and confirm (see [Email reports](#email-reports)). Built with pure vanilla JavaScript; no bundler, no dependencies.

## Installation

Install SecureView from the [Chrome Web Store](https://chromewebstore.google.com/detail/secureview/ojhmodiiehcingcnhlglenenoemmegim).

## Loading the Extension for Testing

1. Open `chrome://extensions/` in Chrome
2. Enable "Developer mode"
3. Click "Load unpacked" and select the `chrome/` directory
4. After code changes, click the reload button on the extension card

Loaded this way the extension talks to the **dev** backend (`dev.secureview.websaleem.com`), which is what
`chrome/shared/config.js` and `host_permissions` point at in source. Only a production zip built by
`scripts/build-zip.sh` points at production.

## Releasing

SecureView ships through two Chrome Web Store entries:

| Channel | Store entry name | Trigger | Workflow |
|---|---|---|---|
| Production | `SecureView` | push to `main` (chrome/** changes) | `.github/workflows/release.yml` |
| Beta | `SecureView Beta` | push to `dev` (chrome/** changes) | `.github/workflows/release.yml` |

The workflow can also be run on demand via **Actions → Run workflow**.

### Local build

`scripts/build-zip.sh` reads the version from `chrome/manifest.json` and produces a Chrome-Web-Store-ready zip from a staged copy under `build/<channel>/` — your source tree is never mutated. The beta channel rewrites `manifest.name` to `SecureView Beta` and repoints every `https://secureview.websaleem.com` link (privacy, terms, install and uninstall pages) at `https://dev.secureview.websaleem.com`, so a beta build only ever links to the dev site.

```bash
./scripts/build-zip.sh                     # → SecureView-<version>.zip
CHANNEL=beta ./scripts/build-zip.sh        # → SecureView-Beta-<version>.zip
```

There is no bundler or `npm install` step — the extension is plain JS loaded via
`<script>` and `importScripts`. For the production channel the script points the extension at
`PROD_CLOUDFRONT_URL`, a bare https origin that defaults to `https://secureview.websaleem.com`;
it rewrites **both** `shared/config.js` and the `host_permissions` entry in `manifest.json`.
They have to move together — the service worker's `fetch` is blocked if `host_permissions`
doesn't cover the host it calls, so patching only the config silently breaks categorization
in the built zip.

`npm run build` and `npm run build:beta` are shortcuts for the two commands above.

### Shipping a release

Two conditions must BOTH hold for a push to reach the store — miss either one and
the run either never starts or builds a zip and quietly skips the upload:

1. **The commit touches `chrome/**`.** The workflow's `paths:` filter ignores
   everything else, so a docs- or workflow-only commit triggers no run at all.
2. **The commit message contains `[deploy]`.** Without it the job builds and
   archives the zip but skips the publish step. This is the gate that makes an
   ordinary push safe: routine commits to `main` never ship to users by accident.

```bash
# 1. Bump version in chrome/manifest.json (a version already live on that
#    listing is rejected by the store; the two channels version independently).
# 2. Commit with the [deploy] marker, touching something under chrome/:
git commit -m "release: 1.0.10 [deploy]"

# 3. Push to the channel's branch:
git push origin dev      # beta       -> CWS_EXTENSION_ID_BETA
git push origin main     # production -> CWS_EXTENSION_ID

# 4. Watch the workflow in GitHub Actions; it will:
#    - build the zip with the right channel (beta for dev, production for main)
#    - upload + auto-publish via chrome-webstore-upload-cli
#    - archive the zip as a workflow artifact for 90 days (even if upload fails)
```

To publish without a code change — re-running a release whose upload failed on
credentials, for instance — use **Actions → Deploy Chrome Extension → Run
workflow**, pick the branch, and tick **Publish to Chrome Web Store**. That path
bypasses both conditions above.

Chrome Web Store review usually clears within a few hours for an established item.

#### When the upload step fails

The error at `Fetching token...` tells you which of the three CWS secrets is wrong:

| Error | Meaning | Fix |
|---|---|---|
| `invalid_grant` | refresh token expired or revoked | regenerate it; check the consent screen is "In production" (see below) |
| `unauthorized_client` | token is valid but was minted by a *different* OAuth client than `CWS_CLIENT_ID`/`CWS_CLIENT_SECRET` | regenerate the token with ⚙️ **Use your own OAuth credentials** ticked, pasting the same id/secret held in the GitHub secrets |
| `invalid_client` | client id or secret itself is wrong | re-copy both from the Cloud Console credentials page |

A refresh token is bound to the client that minted it, so rotating the client
secret or creating a new OAuth client invalidates the token — update all three
secrets together, in one pass. The zip is archived as an artifact regardless, so
a failed upload can always be finished by hand from the developer dashboard
instead of re-running the build.

### One-time setup — Chrome Web Store API credentials

Required GitHub Actions secrets (Settings → Secrets and variables → Actions):

| Secret | Used by | Notes |
|---|---|---|
| `CWS_CLIENT_ID` | both | OAuth client id from Google Cloud |
| `CWS_CLIENT_SECRET` | both | OAuth client secret |
| `CWS_REFRESH_TOKEN` | both | OAuth refresh token (long-lived) |
| `CWS_EXTENSION_ID` | production | id of the production listing |
| `CWS_EXTENSION_ID_BETA` | beta | id of the separate beta listing |
| `PROD_CLOUDFRONT_URL` | production | optional; defaults to `https://secureview.websaleem.com` |

The first three CWS values are tied to your Google account and shared across channels; the extension ids differ because the two listings are independent items in the store.

#### Generating client_id, client_secret, refresh_token

1. **Google Cloud Console** → create or pick a project → **APIs & Services → Library** → enable **Chrome Web Store API**.
2. **APIs & Services → OAuth consent screen** → user type **External**, add yourself as a Test User, then **set Publishing status to "In production"**.

   > **Do not leave it in "Testing".** Google expires refresh tokens for apps in
   > Testing status after **7 days**, after which every release fails with
   > `invalid_grant: Token has been expired or revoked` at the `Fetching token...`
   > step — before the zip is ever uploaded. Publishing the consent screen removes
   > that expiry. You will see an "unverified app" warning during the one-off
   > authorization; that is expected and safe to continue past, since you are the
   > only user of your own OAuth client.
3. **APIs & Services → Credentials → Create credentials → OAuth client ID**.
   - Set application type to **Web application**.
   - Under **Authorized redirect URIs**, add exactly: `https://developers.google.com/oauthplayground`
   - Save the JSON. The `client_id` and `client_secret` from this file are your first two GitHub secrets.
4. Generate the refresh token via the OAuth Playground (one-off — keep the result safe):
   - Open <https://developers.google.com/oauthplayground>
   - **CRITICAL FIRST STEP**: Click the gear icon ⚙️ (top right) → check **Use your own OAuth credentials** → paste your `client_id` + `client_secret`. Close the settings panel. If you skip this, Google uses its default Client ID and your uploads will fail with `unauthorized_client`.
   - In **Step 1**, scroll down to "Input your own scopes" and paste exactly: `https://www.googleapis.com/auth/chromewebstore`
   - Click **Authorize APIs**. Sign in with the Google account that owns the Chrome Web Store listings and grant consent.
   - In **Step 2**, click **Exchange authorization code for tokens**. The `Refresh token` displayed is your `CWS_REFRESH_TOKEN`.

5. Copy the extension ids from the Chrome Web Store dashboard (URL: `https://chrome.google.com/webstore/devconsole/<account>/<extension-id>`) and put them in `CWS_EXTENSION_ID` (production) and `CWS_EXTENSION_ID_BETA`.

If `auto-publish` ever fails with `ITEM_PENDING_REVIEW` or similar, the upload still landed — you can finish the publish manually from the developer dashboard.

<details>
<summary>Alternative: get the refresh token without the Playground</summary>

Create the OAuth client as a **Desktop app** instead of a Web application, then
authorise it directly. Open this URL in a browser signed in as the account that
owns the listings:

```text
https://accounts.google.com/o/oauth2/auth?response_type=code&scope=https://www.googleapis.com/auth/chromewebstore&client_id=YOUR_CLIENT_ID&redirect_uri=urn:ietf:wg:oauth:2.0:oob
```

Approve, copy the authorization code it shows, and exchange it:

```bash
curl "https://accounts.google.com/o/oauth2/token" -d "client_id=YOUR_CLIENT_ID&client_secret=YOUR_CLIENT_SECRET&code=YOUR_AUTHORIZATION_CODE&grant_type=authorization_code&redirect_uri=urn:ietf:wg:oauth:2.0:oob"
```

The `refresh_token` in the JSON response is `CWS_REFRESH_TOKEN`.

</details>

## Architecture

### End-to-End Flow

```
┌─────────────────────────────────────────────────────────────────┐
│                        Chrome Extension                          │
│                                                                  │
│  ┌─────────────────┐  PAGE_READY      ┌──────────────────────┐  │
│  │ content_        │  (title)         │ background.js        │  │
│  │ script.js       │ ───────────────▶ │ (Service Worker)     │  │
│  │                 │  USER_ACTIVE     │                      │  │
│  │ • Sends title   │ ───────────────▶ │ • Tracks active tab  │  │
│  │   on doc ready  │                  │ • Measures dwell time│  │
│  │ • Watches <title│                  │ • Eager categorize   │  │
│  │   > for SPA     │                  │   on PAGE_READY      │  │
│  │   changes       │                  │ • Flushes every 60s  │  │
│  └─────────────────┘                  └──────────┬───────────┘  │
│                                                  │              │
│  ┌──────────────────────────────────────┐        │ categorize   │
│  │ popup.html / popup.js / popup.css    │        ▼              │
│  │                                      │  ┌─────────────────┐  │
│  │ • Category + site views              │  │ categorizer.js  │  │
│  │ • Today / 7-day + per-day breakdown  │  │                 │  │
│  │ • Live-updates via                   │  │ 1. Rule-based   │  │
│  │   storage.onChanged                  │  │    (categories  │  │
│  └──────────────────────────────────────┘  │    .js)         │  │
│           ▲  storage update                │ 2. AI fallback  │  │
│           └────────────────────────────────│    for "Other"  │  │
│                                            └────────┬────────┘  │
│  ┌──────────────────────────────────────┐           │           │
│  │ shared/logger.js                     │           │           │
│  │ shared/categories.js                 │           │           │
│  └──────────────────────────────────────┘           │           │
└────────────────────────────────────────────────────┼────────────┘
                                                      │ HTTPS
                                                      │
                                                      ▼
                                             ┌─────────────────┐
                                             │   CloudFront    │
                                             │  Distribution   │
                                             │ (WAF Rate Limit)│
                                             └────────┬────────┘
                                                      │
                                                      ▼
                                             ┌─────────────────┐
                                             │  Lambda@Edge    │
                                             │ origin-request  │
                                             │                 │
                                             │ • Signs Request │
                                             │   with AWS IAM  │
                                             │   (SigV4)       │
                                             └────────┬────────┘
                                                      │
                                                      ▼
                                             ┌─────────────────┐
                                             │   API Gateway   │
                                             │   (IAM Auth)    │
                                             └────────┬────────┘
                                                      │
                                                      ▼
                                             ┌─────────────────┐
                                             │     Lambda      │
                                             │  (classifier)   │
                                             └────────┬────────┘
                                                      │
                                                      ▼
                                             ┌─────────────────┐
                                             │  Amazon Bedrock │
                                             │ (AI category    │
                                             │  inference)     │
                                             └─────────────────┘
```

The AI pipeline is only invoked for domains that fall through rule-based matching as "Other" (or for all domains when `force_cloudfront` is enabled). Results are cached in `chrome.storage.local` under `br_cat_cache`: an answer is kept for 30 days, an "Other" answer for 24 hours, and a failed request is not retried for 10 minutes — so a domain is not re-sent on every tick. The backend is protected by an AWS WAF rate limit on CloudFront, and Lambda@Edge securely signs the request using AWS IAM (SigV4) before forwarding it to API Gateway.

Categorization is triggered **immediately** when the content script sends `PAGE_READY` (on `document` load complete, and again whenever `<title>` changes for SPAs). The result is written to the domain entry in `chrome.storage.local` right away, and the open popup re-renders via `storage.onChanged`.

### Extension Components

The extension's runtime components communicate via Chrome APIs:

**`background/background.js` (Service Worker)** — The core tracking engine. Maintains session state in `chrome.storage.session` (key: `sv_session`) so it survives service worker restarts. Tracks active tab, window focus, and idle state. A navigation switches tracking to the new site as soon as it commits; when the page's own title arrives (or the content script sends `PAGE_READY`) it calls `triggerEagerCategorization()`, which classifies the hostname+title and writes the result to the domain entry — no waiting for the alarm. Excluded sites are neither tracked nor classified, and only a URL's origin is stored, never its path or query. On each tick it also checks whether an email report is due (`maybeSendReport()`) and prunes daily records older than 8 days. Flushes accumulated dwell time to `chrome.storage.local` every 60 seconds via an alarm, and also on every tab switch. On first install (`onInstalled` reason `"install"`) opens `https://secureview.websaleem.com/installsuccess.html` in a new tab. `setUninstallURL` points to `https://secureview.websaleem.com/uninstall.html` so Chrome opens it automatically when the extension is removed.

**`content/content_script.js`** — Injected into all pages. Sends `PAGE_READY` (`{ title }`) to the background as soon as `document` load fires; re-sends whenever the `<title>` element changes (MutationObserver) to catch SPA navigation; re-sends on `visibilitychange` when the tab becomes visible again. Also detects user activity (mouse, keyboard, scroll) and sends `USER_ACTIVE` at most every 10 seconds while active; synthetic events (`event.isTrusted === false`) are ignored, so a page cannot fake activity.

**`popup/popup.html` + `popup.js` + `popup.css`** — The extension popup UI. Two render modes selected by the **Today / 7 days** toggle: today reads `data_YYYY_MM_DD` directly, while the 7-day view runs `loadWeekData()` which aggregates the last 7 daily records into the same `{ domains, categories, totalSeconds, byDay }` shape (per-domain seconds summed; category fields taken from the most-recent visit so re-categorized domains show their latest label). In week mode the popup renders an extra `#day-breakdown` strip — 7 mini-bars sized proportionally to the busiest day — so you can see when you actually spent the time. The "Now:" indicator and exclude/clear flow always operate on today's data regardless of which period is on screen, so toggling to week mode never accidentally wipes history. Subscribes to `chrome.storage.onChanged` for any `data_*` key so today and week views both update live the moment the background writes a categorization result — without reopening the popup. Two overlays sit on top: **History** (a 7-day graph and list) and **Settings** (email reports, debug logging, force AI classification, excluded domains).

**`shared/logger.js`** — Loaded in all four contexts (background SW, content script, popup, categorizer). Provides `Logger.debug/info/warn/error(module, message, ...args)`. Every log line is prefixed with a timestamp (`YYYY-MM-DD HH:MM:SS.mmm`), level, and module name. Errors always print; all other levels are gated by the `debug_config` flag (see Runtime Settings Flags below).

**`shared/categories.js`** — Shared module imported by both `background.js` (via `importScripts`) and `popup.html` (via `<script>`). Defines categories with domain lists, keyword patterns, icons, and colors. Matching order: exact domain → subdomain → path-scoped rules (`google.com/travel`) → keyword scan. Host and path are matched as separate components, so a lookalike like `amazon.com.attacker.net` does **not** inherit the real domain's category. Note the keyword scan still matches a leading hostname label, so `paypal.com.phish.example` is keyword-matched as Finance — categorization is a labelling heuristic, not a phishing defence, and should never be treated as a trust signal.

**`shared/categorizer.js`** — Imported by `background.js` via `importScripts`. Provides `categorizeUrlEnhanced(url, title)`, an async drop-in for `categorizeUrl()`. Rule-based first; for "Other" domains it calls a CloudFront distribution. Flow: `CloudFront (WAF) → Lambda@Edge (origin-request signs request) → API Gateway → Lambda → Bedrock`. The request body is `{ hostname, title }` and nothing else — the URL is never sent. Retries up to 2× with exponential backoff to handle Lambda@Edge cold starts. Results cached under `br_cat_cache` (30 days; 24 hours for "Other"; capped at 5,000 hosts). Fails silently if unreachable, and backs off that host for 10 minutes.

**`shared/report.js` + `shared/reporter.js`** — Email reports. `report.js` is pure arithmetic (which days a daily or weekly report covers, and the aggregation), with no `chrome.*` calls so it can be tested directly. `reporter.js` talks to storage and the `/report/*` endpoints. See [Email reports](#email-reports).

**`shared/config.js`** — The backend origin (`CF_CONFIG.url` for `/categorize`, `CF_CONFIG.reportBase` for `/report`). Dev in source; `scripts/build-zip.sh` swaps in production.

### Backend deployment

The backend is **three CloudFormation stacks per environment**. The first split is forced
by AWS, not preference: Lambda@Edge functions and `CLOUDFRONT`-scoped WAF WebACLs
exist only in `us-east-1`, and CloudFormation cannot import values across regions.

| Stack | Region | Contents |
|---|---|---|
| `secureview-api-<env>` | ap-southeast-2 | Classifier Lambda, API Gateway (`AWS_IAM`), stage, log group |
| `secureview-edge-cdn-<env>` | us-east-1 | Lambda@Edge signer, WAF rate limit (dev), optionally a CloudFront distribution |
| `secureview-reports-<env>` | ap-southeast-2 | Report Lambda, subscriber table (DynamoDB), `/report/*` routes on the API above |

Deploy the classifier for either environment with one command — it packages both
Lambdas, deploys the first two stacks in order, and feeds the API stack's outputs
into the CDN stack. Email reports are a separate script, so that a report change
can never redeploy the classifier or its signer:

```bash
cp deploy.env.example deploy.env   # first run only: fill in the identifiers
./scripts/deploy-backend.sh dev    # or: prod — classifier + edge signer
./scripts/deploy-reports.sh dev    # or: prod — email reports
```

Both environments **adopt the CloudFront distribution that already serves the
website** rather than creating one, because it holds the alias and certificate.
The stack owns the signer; `scripts/attach-api-behaviour.py` adds the
`/categorize` behaviour to the distribution and `scripts/attach-report-behaviour.py`
adds `/report/*`. Production keeps its own CloudFront-managed WAF ACL; dev gets
the rate-limiting ACL from the template, including a tighter rule on
`/report/subscribe`. `attach-report-behaviour.py` never moves an existing
`/report/*` behaviour to an older signer version than it already has.

`deploy.env` holds the AWS account id, the CloudFront distribution and OAC ids,
and the prod certificate ARN. It is gitignored. None of those are secrets, but
this repository is public and together they name the exact infrastructure the
scripts deploy to — which is free reconnaissance for anyone reading. Both
scripts fail with a named variable rather than falling back to a default, and
`teardown-legacy.sh` refuses to run at all until `SECUREVIEW_ACCOUNT_ID` matches
the caller's account. Environment variables take precedence, so CI can supply
the values without a file.

Lambda code is uploaded under a **content-hashed S3 key**. A code change changes
the key, which replaces the `Lambda::Version`, which repoints the CloudFront
association — all in one deploy. This is deliberate: the previous process ran
`update-function-code` alone, which never reached live traffic because the
distribution stayed pinned to an older version.

Three CloudFront settings are load-bearing — in `secureview-edge-cdn.yml` and in
the attach scripts alike — and each was broken in the setup this replaced:

1. **`CacheBehaviors` order** — CloudFront takes the first matching pattern, so
   `/categorize` and `/report/*` must precede the `*` site catch-all. A `*` behaviour allowing
   only GET/HEAD was shadowing the API and returning 403 to every POST.
2. **`IncludeBody: true`** — the signer reads `request.body`; without it the body
   never arrives and the function rejects its own traffic.
3. **`OriginPath: /<stage>`** — CloudFront prepends this *after* the function
   runs, so the function signs `OriginPath + uri`. Both are derived from the
   event, so template and code cannot drift.

`scripts/teardown-legacy.sh` (dry-run by default) removes the superseded stacks
and the hand-made resources they drifted away from. Every target is named
explicitly, since the account hosts unrelated projects.

### Runtime Settings Flags

The two flags below are toggled live via `chrome.storage.local` — no extension reload required. Both also have a switch in the popup's Settings. To set them by hand, open DevTools on any extension page (background SW, popup) and run the snippet under the table. The two report keys are listed for reference; change those through Settings, which also starts the confirmation.

| Flag | Storage key | Effect |
|---|---|---|
| Debug logging | `debug_config` | Enables/disables all `Logger.debug/info/warn` output across every context. Errors always print. On by default in beta builds; off in prod. |
| Force AI classification | `force_cloudfront` | Bypasses rule-based matching for all sites and sends every site's hostname and title straight to the AWS pipeline. Useful for testing Bedrock responses against known domains. Browser-internal pages (`chrome://`, `about:`) are always classified locally regardless of this flag. |
| Report address | `reportEmail` | Email address entered in Settings. Sent to the backend to subscribe — see "Email reports" below. Empty means reports are off. |
| Report frequency | `emailReportFreq` | `daily` or `weekly`. |

```js
// Debug logging
chrome.storage.local.set({ debug_config: { enabled: true } })   // enable
chrome.storage.local.set({ debug_config: { enabled: false } })  // disable

// Force AI classification (skip rule-based matching)
chrome.storage.local.set({ force_cloudfront: true })   // enable
chrome.storage.local.set({ force_cloudfront: false })  // disable
```

Both flags are watched via `chrome.storage.onChanged`, so changes take effect immediately in all active contexts. Excluded sites are not sent for classification even with `force_cloudfront` on.

### Email reports

Reports are optional and off until an address is entered in Settings. There is
**no account system**: an install is identified by a random `clientId` it
generates and stores locally, and the address is proven by a confirmation link.

1. **Subscribe.** Entering an address posts `{ email, clientId }` to
   `/report/subscribe`. The backend mails a confirmation link to it from
   `verify@secureview.websaleem.com`. Nothing else is sent until it is confirmed.
2. **Confirm.** The link opens a page with a button; only pressing the button
   confirms. A bare GET changes nothing, because mail clients and scanners fetch
   links on their own. The unsubscribe link in every report works the same way.
3. **Send.** On each one-minute tick the worker checks whether a report is due.
   A daily report covers yesterday; a weekly one arrives on Monday and covers the
   previous Monday to Sunday. Both go out between 08:00 and 11:00 local time —
   MV3 alarms only fire while Chrome is running, so a fixed minute cannot be
   promised. If Chrome was closed all morning that report is skipped, not sent
   late. Each window is sent at most once.

**What leaves the device on a send:** the period, total time, the number of sites,
per-category totals, and the top sites (at most 40 hostnames, each with seconds
and category). Excluded sites and zero-second entries are left out. Page titles
and URLs are never included. The backend renders the email and stores only the
subscription — address, `clientId`, tokens and counters — never the browsing data.

Endpoints, all under `/report` on the same distribution and signer as `/categorize`:

| Route | Method | Purpose |
|---|---|---|
| `/report/subscribe` | POST | Start or resend confirmation for an address |
| `/report/status` | POST | Whether this install's address is confirmed |
| `/report/send` | POST | Render and mail one report to a confirmed address |
| `/report/forget` | POST | Delete this install's subscription (sent when the address is cleared or replaced) |
| `/report/confirm` | GET | Confirmation page and button |
| `/report/unsubscribe` | GET | Unsubscribe page and button |

Abuse limits, enforced in `backend/lambda/report/lambda_function.py`: 3 confirmation
emails per address per day, 300 confirmation emails per day overall, and 4 reports
per address per day. Unconfirmed subscriptions expire after 7 days, and confirmed
ones after 90 days with no report sent (renewed on every send), so an uninstalled
install's address does not stay stored.

Beta builds show a **Send now** button in Settings that mails today's data
immediately to the confirmed address. Production builds do not have it.

The earlier Cognito sign-in flow is gone. On upgrade, `clearLegacyAuthStorage()`
deletes any `accessToken`, `idToken`, `refreshToken`, and `customProfileName` it
left behind.

## Storage Schema

**Session state** (`chrome.storage.session`, key: `sv_session`):
```json
{ "currentUrl": "...", "activeTabId": 123, "currentTabTitle": "Page Title", "sessionStart": 1712520000000, "isWindowFocused": true, "isUserIdle": false }
```

**Daily data** (`chrome.storage.local`, key: `data_YYYY_MM_DD`):
```json
{
  "domains": { "github.com": { "url": "https://github.com/", "hostname": "github.com", "title": "GitHub", "seconds": 3600, "category": "Technology", "lastVisit": 1712520000000, ... } },
  "categories": { "Technology": { "seconds": 3600, ... } },
  "totalSeconds": 3600
}
```

`url` is the site's origin only. Daily records older than 8 days are pruned — one
more than a week, so a weekly report sent on Monday still has the whole previous week.

**Other keys** (`chrome.storage.local`):

| Key | Contents |
|---|---|
| `br_cat_cache` | Cloud classification results per hostname |
| `excluded_domains` | Hostnames that are never tracked, classified or reported |
| `reportEmail`, `emailReportFreq` | Report address and frequency |
| `report_state` | `{ clientId, status, sent, ... }` — `status` is `none`, `pending` or `verified`; `sent` lists report windows already mailed |
| `debug_config`, `force_cloudfront` | The runtime flags above |

## Key Timings & Thresholds

| Constant | Value | Purpose |
|---|---|---|
| Idle threshold | 180s | Chrome idle API detection interval. Reading produces no input, so a shorter threshold counted readers as absent |
| Unattended cap | 10 min | Once idle with the window still focused, time keeps accruing for at most this long. A locked screen stops immediately |
| Activity debounce | 10s | Content script `USER_ACTIVE` reporting interval (at most once per 10s) |
| Flush cycle | 60s | Background alarm tick — accumulates dwell time |
| Categorization | Immediate | Triggered by `PAGE_READY` from content script on document load and `<title>` mutation |
| CloudFront timeout | 10s | Per attempt; up to 2 retries with exponential backoff (500 ms, 1 s) |
| Classification cache | 30 days / 24h | Per hostname; the shorter time is for "Other" answers |
| Data retention | 8 days | Daily records older than this are pruned |
| Report send window | 08:00–11:00 local | A report missed in this window is skipped |

## Tests

```bash
npm test
```

Runs every suite in `test/`: the Node ones drive the shipped extension code inside
a stubbed `chrome` API (build output, time accounting, history and report windows,
report scheduling, privacy guards, website links), and the two Python ones exercise
the report Lambda and the edge signer against stubbed AWS clients. Nothing is
installed and nothing touches AWS.

## Important Design Constraints

- **MV3 service worker lifecycle**: The SW can be killed at any time. All mutable state must be written to `chrome.storage.session` before being read back. `ensureTracking()` re-establishes context after restarts.
- **No double-counting**: `flushTime()` advances `sessionStart` to `Date.now()` after each flush, so the same time interval is never counted twice.
- **Date partitioning**: Daily data resets automatically because storage keys use `data_YYYY_MM_DD` format — no explicit reset logic needed.
- **`shared/categories.js` is shared**: Changes to categorization logic affect both tracking (what gets saved) and display (how it's shown). Test both popup views after any change.
- **Today-anchored mutations**: `popup.js` keeps two refs — `todayData` (always today) and `displayData` (today or 7-day aggregate). Any code path that *writes* — exclude/clear, the "Now:" indicator's button, etc. — must use `todayData`, never `displayData`, otherwise toggling to week mode and excluding a site would persist a week-aggregated snapshot back into today's storage key and corrupt the daily history.
