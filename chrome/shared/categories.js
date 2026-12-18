// Hostnames become object keys (data.domains[host], the category cache). Three
// of them collide with JavaScript's object machinery, and `__proto__` is the
// dangerous one: `obj["__proto__"] = x` sets the PROTOTYPE instead of creating a
// property, so a truthiness check like `if (!data.domains[host])` sees
// Object.prototype, skips creation, and the caller then mutates Object.prototype
// itself — polluting every object in the worker.
//
// `http://__proto__/` is a legal URL and `new URL(...).hostname` returns exactly
// that, so this is reachable by navigation on any network that resolves a
// single-label host. Such a host is never real browsing, so refuse the key.
const UNSAFE_HOST_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function isSafeHostKey(hostname) {
  return typeof hostname === "string" && hostname.length > 0 && !UNSAFE_HOST_KEYS.has(hostname);
}

// Whether `hostname` is covered by an exclusion entry. An entry covers its own
// host and every subdomain of it: excluding "example.com" also excludes
// "mail.example.com". Exact matching left subdomains tracked, sent for
// classification and mailed in reports, which is not what "exclude this
// domain" means to anyone. Must stay in step with _excludedBy in report.js.
function excludedBy(hostname, excludedDomains) {
  if (typeof hostname !== "string" || !hostname) return null;
  const host = hostname.toLowerCase().replace(/^www\./, "");
  for (const d of excludedDomains || []) {
    if (typeof d !== "string" || !d) continue;
    if (host === d || host.endsWith("." + d)) return d;
  }
  return null;
}

// Hosts that only make sense inside the user's own network: loopback, private
// and link-local address ranges, single-label names, and the suffixes used for
// intranets and local development. A hostname like these is not a public
// website the classifier could know anything about, and its page title is
// often internal (ticket summaries, router admin pages, dev servers). They are
// categorised locally only: never sent to the classifier, never handed to a
// third-party favicon service.
const LOCAL_ONLY_SUFFIXES = [
  ".local", ".localhost", ".internal", ".intranet", ".corp", ".lan", ".home",
  ".home.arpa", ".test", ".invalid", ".localdomain",
];

function _isPrivateIPv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  // Any IPv4 literal is treated as local-only: a site reached by bare address
  // is almost always a device or an internal service, never a site a public
  // classifier has an opinion on. The ranges are listed for the reader.
  //   10/8, 127/8, 169.254/16, 172.16/12, 192.168/16, 100.64/10 (CGNAT), 0/8
  return m.slice(1).every((o) => Number(o) <= 255);
}

function isLocalOnlyHost(hostname) {
  if (typeof hostname !== "string" || !hostname) return true;
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost") return true;
  // IPv6 literals arrive bracketed from URL().hostname.
  if (host.startsWith("[") || host.includes(":")) return true;
  if (_isPrivateIPv4(host)) return true;
  // Single-label names ("jira", "router") only resolve on a local network.
  if (!host.includes(".")) return true;
  return LOCAL_ONLY_SUFFIXES.some((s) => host.endsWith(s));
}

// URL categorization rules based on domain patterns.
//
// This list is deliberately NOT exhaustive, and should not be grown into an
// index of the web. It exists to answer the common cases offline and for free;
// everything it misses falls through to the Bedrock backend, which is the
// component that is actually supposed to know the long tail. Anything matched
// there is cached per-hostname for 30 days, so a miss costs one round-trip on
// first visit, not one per page view.
//
// So a well-known site being absent here is expected, not a bug. Regional
// mastheads are the clearest example: `news.com.au` matches the "news" keyword
// while `smh.com.au` matches nothing — the initialism carries no signal the
// rules can see, and it resolves correctly via the backend instead. Adding
// domains case by case would mean maintaining that tail by hand forever, which
// is the job the AI pipeline was built to take over.
const CATEGORY_RULES = [
  {
    name: "News & Media",
    icon: "📰",
    color: "#E74C3C",
    domains: [
      "cnn.com", "bbc.com", "bbc.co.uk", "reuters.com", "nytimes.com",
      "theguardian.com", "washingtonpost.com", "forbes.com", "bloomberg.com",
      "apnews.com", "nbcnews.com", "cbsnews.com", "abcnews.go.com",
      "foxnews.com", "npr.org", "theatlantic.com", "huffpost.com",
      "businessinsider.com", "techcrunch.com", "wired.com", "axios.com",
      "politico.com", "vox.com", "slate.com", "thedailybeast.com",
      "usatoday.com", "latimes.com", "nypost.com", "wsj.com",
      "ft.com", "economist.com", "time.com", "newsweek.com",
      "ndtv.com", "thehindu.com", "hindustantimes.com", "timesofindia.com",
      "aljazeera.com", "dw.com", "france24.com", "rt.com"
    ],
    keywords: ["news", "times", "post", "herald", "tribune", "daily", "gazette"]
  },
  {
    name: "Entertainment",
    icon: "🎬",
    color: "#9B59B6",
    domains: [
      "youtube.com", "netflix.com", "hulu.com", "disneyplus.com",
      "primevideo.com", "hbomax.com", "max.com", "peacocktv.com",
      "paramountplus.com", "crunchyroll.com", "funimation.com",
      "spotify.com", "soundcloud.com", "pandora.com", "tidal.com",
      "twitch.tv", "imdb.com", "rottentomatoes.com", "metacritic.com",
      "fandango.com", "vudu.com", "appletv.com", "tv.apple.com",
      "vimeo.com", "dailymotion.com", "bilibili.com", "niconico.jp",
      "9gag.com", "buzzfeed.com", "vice.com"
    ],
    keywords: ["movie", "film", "music", "stream", "video", "tv", "watch"]
  },
  {
    name: "Social Media",
    icon: "💬",
    color: "#3498DB",
    domains: [
      "twitter.com", "x.com", "facebook.com", "instagram.com",
      "linkedin.com", "pinterest.com", "snapchat.com", "tiktok.com",
      "reddit.com", "tumblr.com", "mastodon.social", "threads.net",
      "discord.com", "telegram.org", "web.telegram.org", "signal.org",
      "whatsapp.com", "web.whatsapp.com", "messenger.com",
      "quora.com", "nextdoor.com", "meetup.com", "clubhouse.com"
    ],
    keywords: ["social", "community", "forum", "chat", "connect"]
  },
  {
    name: "Travel",
    icon: "✈️",
    color: "#1ABC9C",
    domains: [
      "booking.com", "airbnb.com", "expedia.com", "hotels.com",
      "tripadvisor.com", "kayak.com", "skyscanner.com", "hopper.com",
      "priceline.com", "orbitz.com", "travelocity.com", "agoda.com",
      "hostelworld.com", "vrbo.com", "homeaway.com",
      "united.com", "delta.com", "aa.com", "southwest.com",
      "britishairways.com", "lufthansa.com", "emirates.com", "airfrance.com",
      "marriott.com", "hilton.com", "hyatt.com", "ihg.com",
      "lonelyplanet.com", "wikitravel.org", "rome2rio.com",
      "google.com/travel", "maps.google.com"
    ],
    keywords: ["travel", "hotel", "flight", "vacation", "trip", "tour", "booking"]
  },
  {
    name: "Shopping",
    icon: "🛒",
    color: "#E67E22",
    domains: [
      "ebay.com", "etsy.com", "walmart.com", "target.com",
      "bestbuy.com", "costco.com", "homedepot.com", "lowes.com",
      "wayfair.com", "overstock.com", "chewy.com", "zappos.com",
      "nordstrom.com", "macys.com", "gap.com", "oldnavy.com",
      "nike.com", "adidas.com", "underarmour.com", "reebok.com",
      "aliexpress.com", "wish.com", "shein.com", "asos.com",
      "shopify.com", "zara.com", "hm.com", "uniqlo.com",
      "newegg.com", "bhphotovideo.com", "adorama.com"
    ],
    keywords: ["shop", "store", "buy", "cart", "deal", "sale", "market"]
  },
  {
    name: "Technology",
    icon: "💻",
    color: "#2ECC71",
    domains: [
      "aws.amazon.com", "github.com", "gitlab.com", "bitbucket.org", "stackoverflow.com",
      "stackexchange.com", "developer.mozilla.org", "w3schools.com",
      "medium.com", "dev.to", "hashnode.com", "hackernews.com",
      "news.ycombinator.com", "producthunt.com", "techradar.com",
      "theverge.com", "arstechnica.com", "engadget.com", "gizmodo.com",
      "digitaltrends.com", "tomsguide.com", "tomshardware.com",
      "npmjs.com", "pypi.org", "crates.io", "rubygems.org",
      "codepen.io", "jsfiddle.net", "replit.com", "codesandbox.io",
      "docs.google.com", "atlassian.com", "jira.com",
      "confluence.com", "trello.com"
    ],
    keywords: ["tech", "code", "dev", "software", "api", "docs", "developer"]
  },
  {
    name: "Education",
    icon: "📚",
    color: "#F39C12",
    domains: [
      "coursera.org", "udemy.com", "edx.org", "khanacademy.org",
      "duolingo.com", "skillshare.com", "linkedin.com/learning",
      "pluralsight.com", "udacity.com", "datacamp.com",
      "wikipedia.org", "britannica.com", "scholarpedia.org",
      "jstor.org", "researchgate.net", "academia.edu",
      "google.com/scholar", "scholar.google.com",
      "mit.edu", "stanford.edu", "harvard.edu", "coursera.org",
      "codecademy.com", "freecodecamp.org", "theodinproject.com",
      "leetcode.com", "hackerrank.com", "codewars.com",
      "twinkl.com.au", "content.twinkl.co.uk", "twinkl.co.uk"
    ],
    keywords: ["learn", "edu", "course", "school", "university", "academy", "tutorial"]
  },
  {
    name: "Finance",
    icon: "💰",
    color: "#27AE60",
    domains: [
      "chase.com", "bankofamerica.com", "wellsfargo.com", "citi.com",
      "capitalone.com", "discover.com", "americanexpress.com",
      "paypal.com", "venmo.com", "cashapp.com", "zelle.com",
      "robinhood.com", "etrade.com", "fidelity.com", "schwab.com",
      "vanguard.com", "tdameritrade.com", "coinbase.com", "binance.com",
      "mint.com", "personalcapital.com", "ynab.com", "nerdwallet.com",
      "creditkarma.com", "bankrate.com", "investopedia.com",
      "finance.yahoo.com", "marketwatch.com", "cnbc.com"
    ],
    keywords: ["bank", "finance", "invest", "crypto", "stock", "pay", "money", "wallet"]
  },
  {
    name: "Health & Fitness",
    icon: "🏃",
    color: "#16A085",
    domains: [
      "webmd.com", "mayoclinic.org", "healthline.com", "medicalnewstoday.com",
      "nih.gov", "cdc.gov", "who.int", "medlineplus.gov",
      "myfitnesspal.com", "strava.com", "garmin.com", "fitbit.com",
      "nike.com/training", "beachbodyondemand.com", "peloton.com",
      "headspace.com", "calm.com", "betterhelp.com", "talkspace.com",
      "healthgrades.com", "zocdoc.com", "teladoc.com"
    ],
    keywords: ["health", "fitness", "medical", "diet", "workout", "wellness", "doctor"]
  },
  {
    name: "Productivity",
    icon: "⚡",
    color: "#8E44AD",
    domains: [
      "gmail.com", "mail.google.com", "outlook.com", "yahoo.com/mail",
      "mail.yahoo.com", "protonmail.com", "fastmail.com",
      "drive.google.com", "calendar.google.com",
      "docs.google.com", "sheets.google.com", "slides.google.com",
      "office.com", "microsoft365.com", "teams.microsoft.com",
      "zoom.us", "meet.google.com", "webex.com", "gotomeeting.com",
      "dropbox.com", "box.com", "onedrive.com", "icloud.com",
      "evernote.com", "notion.so", "airtable.com", "clickup.com",
      "asana.com", "monday.com", "basecamp.com"
    ],
    keywords: ["mail", "email", "calendar", "meet", "office", "workspace", "task"]
  },
  {
    name: "Gaming",
    icon: "🎮",
    color: "#C0392B",
    domains: [
      "steampowered.com", "store.steampowered.com", "epicgames.com",
      "origin.com", "ea.com", "battle.net", "ubisoft.com",
      "gog.com", "itch.io", "gamejolt.com", "kongregate.com",
      "miniclip.com", "poki.com", "crazygames.com", "y8.com",
      "ign.com", "gamespot.com", "kotaku.com", "polygon.com",
      "pcgamer.com", "rockpapershotgun.com", "eurogamer.net",
      "youtube.com/gaming"
    ],
    keywords: ["game", "gaming", "play", "esport", "rpg", "mmo"]
  },
  {
    name: "Jobs & Careers",
    icon: "💼",
    color: "#34495E",
    domains: [
      "linkedin.com/jobs", "indeed.com", "glassdoor.com", "monster.com",
      "ziprecruiter.com", "simplyhired.com", "careerbuilder.com", "dice.com",
      "upwork.com", "fiverr.com", "freelancer.com", "toptal.com",
      "pageuppeople.com", "lever.co", "greenhouse.io", "workday.com",
      "seek.com.au", "seek.co.nz"
    ],
    keywords: ["job", "career", "employ", "work", "recruit", "hire", "resume", "talent"]
  },
  {
    name: "Business",
    icon: "📈",
    color: "#2980B9",
    domains: [
      "hbr.org", "entrepreneur.com", "inc.com"
    ],
    keywords: ["business", "corporate", "enterprise", "industry", "company"]
  },
  {
    name: "Real Estate",
    icon: "🏠",
    color: "#D35400",
    domains: [
      "zillow.com", "realtor.com", "trulia.com", "redfin.com",
      "apartments.com", "rightmove.co.uk", "zoopla.co.uk", "domain.com.au",
      "realestate.com.au"
    ],
    keywords: ["realestate", "property", "realty", "housing", "mortgage", "apartment"]
  },
  {
    name: "Arts & Design",
    icon: "🎨",
    color: "#AB47BC",
    domains: [
      "behance.net", "dribbble.com", "deviantart.com", "artstation.com",
      "canva.com", "figma.com", "sketch.com", "pixiv.net"
    ],
    keywords: ["art", "design", "creative", "photo", "graphic", "illustration", "museum"]
  },
  {
    name: "Automotive",
    icon: "🚗",
    color: "#546E7A",
    domains: [
      "autotrader.com", "cars.com", "kbb.com", "edmunds.com",
      "carmax.com", "cargurus.com", "tesla.com", "ford.com",
      "toyota.com", "honda.com"
    ],
    keywords: ["auto", "car", "vehicle", "truck", "motorcycle", "transport"]
  },
  {
    name: "Science & Nature",
    icon: "🌿",
    color: "#43A047",
    domains: [
      "nasa.gov", "nationalgeographic.com", "nature.com",
      "scientificamerican.com", "space.com", "discovery.com",
      "petfinder.com"
    ],
    keywords: ["science", "nature", "environment", "climate", "animal", "wildlife", "outdoor", "physics", "biology"]
  },
  {
    name: "Religion & Spirituality",
    icon: "🙏",
    color: "#8D6E63",
    domains: [
      "biblegateway.com", "jw.org", "churchofjesuschrist.org",
      "islamicity.org", "astrology.com"
    ],
    keywords: ["religion", "spiritual", "church", "faith", "prayer", "bible", "islam", "hindu", "buddhist", "astrology"]
  },
  {
    name: "Telecommunications",
    icon: "📡",
    color: "#2C3E50",
    domains: [
      "optus.com.au", "telstra.com.au", "vodafone.com.au", "tpg.com.au",
      "att.com", "verizon.com", "t-mobile.com", "sprint.com", "comcast.com", "xfinity.com"
    ],
    keywords: ["telecom", "mobile", "broadband", "internet", "wireless", "cellular", "optus", "telstra", "vodafone"]
  },
  {
    name: "Utilities & Energy",
    icon: "🔌",
    color: "#F1C40F",
    domains: [
      "agl.com.au", "originenergy.com.au", "energyaustralia.com.au", "redenergy.com.au",
      "alintaenergy.com.au", "simplyenergy.com.au", "momentumenergy.com.au",
      "sydneywater.com.au", "ausgrid.com.au",
      "duke-energy.com", "pge.com", "coned.com", "nationalgrid.com",
      "britishgas.co.uk", "octopus.energy", "eonenergy.com"
    ],
    // "gas" and "power" are deliberately absent: hostnameMatchesKeyword treats a
    // match at the start of the hostname as a boundary hit, so "gas" would also
    // claim gasparilla.com and "power" would claim powerpoint-style names.
    keywords: ["energy", "utilities", "electricity", "solarpower"]
  }
];

// True if `keyword` appears in `hostname` aligned to a label boundary —
// either at the start of the hostname / a label, or before a label/path break.
// Both inputs must already be lowercase. Scans every occurrence so a
// late aligned hit (e.g. "sale" in "mywebsaleem.sale.com") isn't missed
// just because an earlier mid-label one was.
function hostnameMatchesKeyword(hostname, keyword) {
  let idx = hostname.indexOf(keyword);
  while (idx !== -1) {
    const before = idx === 0 ? "^" : hostname[idx - 1];
    const afterIdx = idx + keyword.length;
    const after = afterIdx === hostname.length ? "$" : hostname[afterIdx];
    const startBoundary = before === "^" || before === "." || before === "-";
    const endBoundary   = after  === "$" || after  === "." || after  === "-";
    if (startBoundary || endBoundary) return true;
    idx = hostname.indexOf(keyword, idx + 1);
  }
  return false;
}

function categorizeUrl(url) {
  if (!url || url.startsWith("chrome://") || url.startsWith("chrome-extension://") || url === "about:blank") {
    return { name: "System", icon: "⚙️", color: "#95A5A6" };
  }

  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname.toLowerCase().replace(/^www\./, "");
    const pathname = urlObj.pathname.toLowerCase();

    // Domain and subdomain matches, including the path-scoped entries in the
    // rule set ("google.com/travel", "linkedin.com/jobs", "youtube.com/gaming").
    //
    // This used to be a `(hostname + pathname).startsWith(domain)` test, which
    // matched any hostname merely *beginning* with a known domain — so the
    // lookalike "amazon.com.attacker.net" was categorised as the real
    // amazon.com. Matching the host component and the path separately keeps the
    // path rules working without treating a prefix as an identity.
    for (const category of CATEGORY_RULES) {
      for (const domain of category.domains) {
        const slash = domain.indexOf("/");
        const ruleHost = slash === -1 ? domain : domain.slice(0, slash);
        const rulePath = slash === -1 ? "" : domain.slice(slash);

        const hostMatches = hostname === ruleHost || hostname.endsWith("." + ruleHost);
        if (!hostMatches) continue;

        // A path rule matches on whole segments only, so "/gaming" does not
        // match "/gamingfoo".
        if (rulePath && !(pathname === rulePath || pathname.startsWith(rulePath + "/"))) continue;

        return { name: category.name, icon: category.icon, color: category.color };
      }
    }

    // Keyword matching in hostname.
    // Keyword must align to a label boundary (start/end of hostname or a `.`/`-`)
    // so substrings inside unrelated names don't trigger false positives.
    // Examples:
    //   "news"  matches "news.com", "mynews.com", "online-news.com", "ndtv.news"
    //   "sale"  does NOT match "websaleem.com" (the bug this guard fixes)
    //   "shop"  matches "shop.com", "online-shop.com", "shopstyle.com"
    //   "shop"  does NOT match "bishopusa.com"
    for (const category of CATEGORY_RULES) {
      for (const keyword of category.keywords) {
        if (hostnameMatchesKeyword(hostname, keyword)) {
          return { name: category.name, icon: category.icon, color: category.color };
        }
      }
    }
  } catch (e) {
    // Invalid URL
  }

  return { name: "Other", icon: "🌐", color: "#7F8C8D" };
}

// Export for use in background.js and popup.js
if (typeof module !== "undefined") {
  module.exports = { categorizeUrl, CATEGORY_RULES, isSafeHostKey, isLocalOnlyHost, excludedBy };
}

