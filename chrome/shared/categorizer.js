// URL categorization via CloudFront + Lambda@Edge + API Gateway + Lambda + Bedrock.
// Uses rule-based matching first; for unrecognized ("Other") domains it calls the
// CloudFront distribution, which sits in front of API Gateway.
//
// Request flow:
//   Extension → CloudFront → Lambda@Edge (origin-request)
//                          → signs the request with SigV4 using its own execution
//                            role, so API Gateway's IAM authorizer accepts it
//                          → API Gateway → Lambda → Bedrock
//
// The extension holds no credential of any kind: the signature is added at the
// edge, where the browser never sees it. An earlier design used a shared
// x-origin-token that Lambda@Edge swapped for an x-api-key; neither exists any
// more, so do not add either header here.
//
// CloudFront endpoint input:  { "hostname": "...", "title": "..." }
// CloudFront endpoint output: { "category": "Technology" }

const BR_CACHE_KEY    = "br_cat_cache";
const FORCE_CF_KEY    = "force_cloudfront";
const BR_TIMEOUT_MS   = 10000;  // slightly higher than API Gateway direct to absorb Lambda@Edge cold starts
const CACHE_VERSION   = 1;
const CACHE_TTL_MS    = 30 * 24 * 60 * 60 * 1000; // 30 days
// How long the backend's "Other" is remembered. Much shorter than a real answer
// — it is a non-answer, and pinning it for 30 days once hid a site from a
// category added later — but not zero: with no memory at all, every site the
// backend could not place was re-sent on every one-minute tick and every title
// change, each time carrying the current page title. Measured: 11 requests in
// 10 minutes for one open tab.
const OTHER_TTL_MS    = 24 * 60 * 60 * 1000;
// After a failed call (timeout, 4xx/5xx, offline) leave the host alone for a
// while instead of retrying three times a minute per open tab. In memory only:
// a worker restart forgetting it is fine.
const FAILURE_BACKOFF_MS = 10 * 60 * 1000;
const _failedUntil = new Map();
// Hard ceiling on cached hostnames. At roughly 70 bytes per entry this caps
// the cache near 350KB, well inside the ~10MB chrome.storage.local quota that
// the day records also share.
const MAX_CACHE_ENTRIES = 5000;
const LOG_CAT         = "CATEGORIZER";

// In-memory cache of the flag; kept in sync via storage listener.
let _forceCloudFront = false;
chrome.storage.local.get([FORCE_CF_KEY], (result) => {
  _forceCloudFront = result[FORCE_CF_KEY] === true;
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && FORCE_CF_KEY in changes) {
    _forceCloudFront = changes[FORCE_CF_KEY].newValue === true;
    Logger.info(LOG_CAT, `force_cloudfront ${_forceCloudFront ? "enabled" : "disabled"}`);
  }
});

const MAX_RETRIES      = 2;
const RETRY_BASE_MS    = 500;  // exponential backoff: 500 ms, 1000 ms


// Returns true if the given URL is still a placeholder and should not be called.
function _isPlaceholderUrl(url) {
  if (!url) return true;
  return /your-cloudfront-id|<.*>|example\.com/.test(url);
}


// ─── Category cache ───────────────────────────────────────────────────────────

async function getBRCache() {
  return new Promise((resolve) => {
    chrome.storage.local.get([BR_CACHE_KEY], (result) => {
      resolve(result[BR_CACHE_KEY] || {});
    });
  });
}

// Drop entries that are expired or from an older cache version, then evict the
// oldest until the cache is within MAX_CACHE_ENTRIES. Returns the pruned object.
//
// Without this the cache was unbounded: one entry per distinct hostname ever
// classified, kept forever. The 30-day TTL only ever gated READS — nothing
// deleted anything, and pruneOldData in the background only matches data_* keys.
// That matters more than the raw size, because the whole cache is serialised and
// rewritten on every single miss (below), so the cost of a lookup grew with the
// number of sites the user had ever visited.
function pruneCache(cache) {
  const now = Date.now();
  for (const [host, entry] of Object.entries(cache)) {
    const ts = typeof entry === "object" ? entry.ts : 0;
    const v  = typeof entry === "object" ? entry.v  : null;
    if (v !== CACHE_VERSION || !ts || now - ts > CACHE_TTL_MS) delete cache[host];
  }
  const hosts = Object.keys(cache);
  if (hosts.length > MAX_CACHE_ENTRIES) {
    hosts
      .sort((a, b) => (cache[a].ts || 0) - (cache[b].ts || 0))
      .slice(0, hosts.length - MAX_CACHE_ENTRIES)
      .forEach((h) => delete cache[h]);
  }
  return cache;
}

// Cache writes are a read-modify-write of one shared object, so two
// classifications finishing at once would each read the same snapshot and the
// later write would drop the earlier entry. Chain them.
let _cacheChain = Promise.resolve();
async function setCachedCategory(hostname, categoryName) {
  if (!isSafeHostKey(hostname)) return;
  _cacheChain = _cacheChain.then(async () => {
    const cache = pruneCache(await getBRCache());
    cache[hostname] = { category: categoryName, ts: Date.now(), v: CACHE_VERSION };
    await new Promise((resolve) => {
      chrome.storage.local.set({ [BR_CACHE_KEY]: cache }, () => {
        // Surfaced rather than swallowed: a full quota silently no-ops the
        // write, and a cache that never persists means a network call per page.
        const err = chrome.runtime.lastError;
        if (err) Logger.warn(LOG_CAT, `Category cache write failed: ${err.message}`);
        resolve();
      });
    });
  }).catch((e) => Logger.warn(LOG_CAT, "Category cache update failed", e?.message));
  return _cacheChain;
}

// Returns the cached category name, or null if missing/expired/wrong version.
// Tolerates the legacy string-only entry shape from earlier versions.
function readCachedCategory(cache, hostname) {
  const entry = cache[hostname];
  if (!entry) return null;
  if (typeof entry === "string") return entry; // legacy shape — accept once, will be rewritten on next miss path
  if (entry.v !== CACHE_VERSION) return null;
  const ttl = entry.category === "Other" ? OTHER_TTL_MS : CACHE_TTL_MS;
  if (Date.now() - entry.ts > ttl) return null;
  return entry.category;
}

// ─── CloudFront call (with retry) ────────────────────────────────────────────

// Each attempt gets its own AbortSignal so a timeout on attempt N doesn't
// instantly fail attempts N+1, N+2 (the previous shared-signal approach made
// retries useless against Lambda@Edge cold starts).
async function fetchWithRetry(url, options, attempt = 0) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(BR_TIMEOUT_MS) });
  } catch (e) {
    if (attempt >= MAX_RETRIES) throw e;
    const delay = RETRY_BASE_MS * Math.pow(2, attempt);
    Logger.debug(LOG_CAT, `Retrying after ${delay} ms (attempt ${attempt + 1})`);
    await new Promise(r => setTimeout(r, delay));
    return fetchWithRetry(url, options, attempt + 1);
  }
}

// One request per hostname at a time. The eager categorization on page load
// and the flush that closes the same page's span both miss the cache until the
// first answer lands, and each used to make its own network call.
const _inFlight = new Map();

function classifyWithCloudFront(url, hostname, title) {
  const pending = _inFlight.get(hostname);
  if (pending) return pending;
  const p = _classifyWithCloudFront(url, hostname, title)
    .finally(() => _inFlight.delete(hostname));
  _inFlight.set(hostname, p);
  return p;
}

async function _classifyWithCloudFront(url, hostname, title) {
  const cache = await getBRCache();
  const cached = readCachedCategory(cache, hostname);
  if (cached) {
    Logger.debug(LOG_CAT, `Cache hit: ${hostname} → ${cached}`);
    // A remembered "Other" means "asked recently, no answer" — the caller
    // falls back to the local rules, exactly as it would on a fresh "Other".
    return cached === "Other" ? null : cached;
  }

  if ((_failedUntil.get(hostname) || 0) > Date.now()) return null;

  const config = getCFConfig();
  if (_isPlaceholderUrl(config?.url)) {
    Logger.debug(LOG_CAT, `CloudFront not configured — skipping ML classification for: ${hostname}`);
    return null;
  }

  // Log the hostname only. The full URL and page title are the most sensitive
  // things this extension handles, and debug logging can be switched on by any
  // user — the console is not the place for them.
  Logger.info(LOG_CAT, `Calling CloudFront for: ${hostname}`);

  const headers = { "Content-Type": "application/json" };

  try {
    const response = await fetchWithRetry(config.url, {
      method:  "POST",
      headers,
      // Hostname and title only. The URL path used to be sent as well; the
      // backend never read it, and paths carry document ids, usernames and
      // reset tokens that have no business leaving the device.
      body:    JSON.stringify({ hostname, title: title || "" })
    });

    if (!response.ok) {
      Logger.warn(LOG_CAT, `CloudFront returned HTTP ${response.status} for: ${hostname}`);
      _failedUntil.set(hostname, Date.now() + FAILURE_BACKOFF_MS);
      return null;
    }

    const data     = await response.json();
    const category = (data.category || "").trim();

    // "Other" is the backend's "I don't know", not an answer. Caching it pinned
    // the domain for the full 30-day TTL — and because the API is only called
    // when the local rules already said "Other", the cached non-answer then
    // short-circuited every later attempt, including after a new category was
    // added for exactly that site. Return it, but don't remember it.
    if (category && category !== "Other") {
      Logger.info(LOG_CAT, `Classified: ${hostname} → ${category}`);
      await setCachedCategory(hostname, category);
      return category;
    }

    if (category === "Other") {
      Logger.info(LOG_CAT, `Backend returned Other for ${hostname} — remembered for a day`);
      await setCachedCategory(hostname, "Other");
      return null;
    }

    Logger.warn(LOG_CAT, `Empty category returned for: ${hostname}`);
  } catch (e) {
    Logger.warn(LOG_CAT, `CloudFront call failed for: ${hostname}`, e?.message);
    _failedUntil.set(hostname, Date.now() + FAILURE_BACKOFF_MS);
  }

  return null;
}

// ─── Public API ───────────────────────────────────────────────────────────────

// Maps a Bedrock category name to an icon and color using keyword matching.
// Checks exact CATEGORY_RULES matches first, then falls back to keyword hints.
function getIconForCategory(categoryName) {
  const rule = CATEGORY_RULES.find(c => c.name === categoryName);
  if (rule) return { icon: rule.icon, color: rule.color };

  const lower = categoryName.toLowerCase();
  const ICON_MAP = [
    // Two categories the backend can return had no row at all and fell
    // through to the generic globe. First in the list because their
    // keywords appear in no other category name, and a safety label
    // should not be at the mercy of a later collision.
    { keywords: ["malware", "phishing", "scam", "fraud"],                                                                icon: "🚨", color: "#D32F2F" },
    { keywords: ["personal"],                                                                                            icon: "👤", color: "#5D6D7E" },
    { keywords: ["finance", "bank", "invest", "crypto", "stock", "money", "insurance", "loan", "mortgage", "accounting"], icon: "💰", color: "#27AE60" },
    { keywords: ["news", "media", "press", "journal", "magazine", "blog", "report"],                                       icon: "📰", color: "#E74C3C" },
    // "sport" deliberately absent: it shadowed the dedicated Sports entry
    // further down, because the first matching row wins. "Esports" still
    // lands on Gaming, which is matched earlier than Sports.
    { keywords: ["entertain", "movie", "film", "music", "stream", "video", "tv", "show", "theatre"],                      icon: "🎬", color: "#9B59B6" },
    { keywords: ["social", "community", "forum", "chat", "message", "dating"],                                            icon: "💬", color: "#3498DB" },
    { keywords: ["travel", "hotel", "flight", "vacation", "trip", "tour", "airline", "airport", "cruise"],                icon: "✈️", color: "#1ABC9C" },
    { keywords: ["shop", "store", "retail", "ecommerce", "marketplace", "fashion", "clothing", "apparel"],                icon: "🛒", color: "#E67E22" },
    { keywords: ["tech", "software", "hardware", "developer", "code", "programming", "cloud", "ai", "saas", "cyber"],     icon: "💻", color: "#2ECC71" },
    { keywords: ["education", "learn", "school", "university", "course", "training", "academic", "research", "science"],  icon: "📚", color: "#F39C12" },
    { keywords: ["health", "fitness", "medical", "doctor", "hospital", "clinic", "pharma", "wellness", "diet"],           icon: "🏃", color: "#16A085" },
    { keywords: ["productiv", "tool", "workspace", "office", "collaborat", "project", "task", "email", "calendar", "job", "career", "employ", "business", "corporate"],       icon: "⚡", color: "#8E44AD" },
    { keywords: ["game", "gaming", "esport", "casino", "gambling"],                                                       icon: "🎮", color: "#C0392B" },
    { keywords: ["food", "restaurant", "recipe", "cook", "drink", "beverage", "delivery"],                                icon: "🍕", color: "#E74C3C" },
    { keywords: ["real estate", "property", "realt", "housing", "mortgage"],                                              icon: "🏠", color: "#795548" },
    { keywords: ["government", "public service", "politic", "legal", "law", "court"],                                     icon: "🏛️", color: "#607D8B" },
    { keywords: ["sport", "football", "soccer", "basketball", "tennis", "cricket", "gym", "athlet"],                      icon: "🏆", color: "#FF9800" },
    { keywords: ["art", "design", "creative", "photo", "graphic", "illustration", "museum"],                              icon: "🎨", color: "#AB47BC" },
    { keywords: ["automotive", "car", "vehicle", "truck", "motorcycle", "transport"],                                     icon: "🚗", color: "#546E7A" },
    { keywords: ["nature", "environment", "climate", "animal", "wildlife", "outdoor"],                                    icon: "🌿", color: "#43A047" },
    { keywords: ["religion", "spiritual", "church", "faith", "prayer"],                                                   icon: "🙏", color: "#8D6E63" },
    { keywords: ["utilit", "energy", "electric", "solar", "gas", "water", "power grid"],                                   icon: "🔌", color: "#F1C40F" },
    { keywords: ["adult", "18+", "explicit"],                                                                              icon: "🔞", color: "#B71C1C" },
  ];

  for (const entry of ICON_MAP) {
    if (entry.keywords.some(k => lower.includes(k))) {
      return { icon: entry.icon, color: entry.color };
    }
  }

  return { icon: "🌐", color: "#7F8C8D" };
}

// Drop-in async replacement for categorizeUrl().
// Rule-based first; CloudFront only for unrecognized ("Other") domains.
// When force_cloudfront is enabled, skips rule-based matching for all sites.
async function categorizeUrlEnhanced(url, title) {
  // Browser-internal pages always use local rules regardless of force_cloudfront.
  if (url.startsWith("chrome://") || url.startsWith("chrome-extension://")) {
    return categorizeUrl(url);
  }

  const ruleResult = categorizeUrl(url);
  if (!_forceCloudFront && ruleResult.name !== "Other") return ruleResult;

  let hostname;
  try {
    hostname = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return ruleResult;
  }

  // Intranet, loopback and private-address hosts stay on the device, even
  // with force_cloudfront on: their names and titles are internal, and the
  // classifier cannot know them anyway.
  if (isLocalOnlyHost(hostname)) return ruleResult;

  const apiCategory = await classifyWithCloudFront(url, hostname, title);
  if (!apiCategory) return ruleResult;

  const { icon, color } = getIconForCategory(apiCategory);
  return { name: apiCategory, icon, color };
}
