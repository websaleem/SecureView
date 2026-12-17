// SecureView Popup Script

const LOG = "POPUP";

// ─── Utilities ────────────────────────────────────────────────────────────────

// Escape strings before interpolating into innerHTML. Page titles, AI-returned
// category names, and user-typed exclusion domains are all attacker-controlled.
function escapeHtml(s) {
  if (s == null) return "";
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Validate a color before letting it into a style="..." attribute. Today the
// values come from hardcoded hex constants, but interpolating raw into CSS
// without a guard is the wrong default — one upstream change to "from AI" and
// it becomes a CSS-injection vector. Falls back to the neutral grey used
// elsewhere if the input doesn't look like a 6-digit hex.
function safeColor(c) {
  return /^#[0-9a-fA-F]{6}$/.test(String(c)) ? c : "#7F8C8D";
}

// Pragmatic email check: one @, no whitespace, a dot-bearing domain. Deliberately
// not RFC 5322 — the goal is to catch typos, not to police valid addresses.
const EMAIL_RE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

function formatDuration(seconds) {
  if (seconds < 60) return `${seconds}s`;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0 && s > 0) return `${m}m ${s}s`;
  return `${m}m`;
}

function formatDurationShort(seconds) {
  if (seconds < 60) return `${seconds}s`;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function getTodayLabel() {
  return new Date().toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric"
  });
}

function getWeekRangeLabel() {
  const end = new Date();
  const start = new Date();
  start.setDate(end.getDate() - 6);
  const fmt = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return `${fmt(start)} – ${fmt(end)}`;
}

// Days shown in the history panel and the week graph. Matches RETENTION_DAYS in
// the background: storage never keeps more than that, so a longer window could
// only ever add permanently empty columns.
const HISTORY_DAYS = 7;

// Storage key for a given date. Mirrors dayKeyFor() in the background, and
// exists so the format is written once here rather than in each caller — it was
// spelled out three times, which is three chances to drift from the regex that
// filters these keys back out.
function dayKeyForDate(d) {
  return `data_${d.getFullYear()}_${String(d.getMonth() + 1).padStart(2, "0")}_${String(d.getDate()).padStart(2, "0")}`;
}

// The last HISTORY_DAYS calendar days, oldest first, with an entry for every day
// whether or not storage holds one.
//
// The gap-filling is the whole point. The history panel used to render only the
// days present in storage, so a day with no activity was not drawn at all —
// and a fresh install, which legitimately has one day of data, looked
// indistinguishable from history having been lost. An absent day now renders as
// an empty column and an explicit row.
//
// `present` separates "nothing was recorded" from "recorded, and it was zero":
// the first is a gap, the second is a day the user genuinely spent no tracked
// time, and the list says which.
function buildDayWindow(byKey) {
  const todayKey = getTodayKey();
  const days = [];
  for (let i = HISTORY_DAYS - 1; i >= 0; i--) {
    const date = new Date();
    date.setDate(date.getDate() - i);
    const key = dayKeyForDate(date);
    const stored = byKey[key];
    days.push({
      key,
      date,
      isToday: key === todayKey,
      present: Boolean(stored),
      data: stored || { domains: {}, categories: {}, totalSeconds: 0 },
      totalSeconds: (stored && stored.totalSeconds) || 0,
    });
  }
  return days;
}

function getTodayKey() {
  return dayKeyForDate(new Date());
}

// Favicons come from Chrome's own favicon cache (the `favicon` permission),
// not from a web service. The previous source, Google's s2/favicons endpoint,
// was handed every hostname in the list each time the popup opened — intranet
// and localhost names included. Chrome already holds an icon for every page the
// user actually visited, so nothing needs to leave the device to show one.
function getFaviconUrl(hostname, size = 32) {
  const pageUrl = `https://${hostname}/`;
  return chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(pageUrl)}&size=${size}`);
}

// ─── Data loading ─────────────────────────────────────────────────────────────

async function loadTodayData() {
  const key = getTodayKey();
  return new Promise((resolve) => {
    chrome.storage.local.get([key], (result) => {
      resolve(result[key] || { domains: {}, categories: {}, totalSeconds: 0 });
    });
  });
}

async function loadAllKeys() {
  return new Promise((resolve) => {
    chrome.storage.local.get(null, (items) => {
      // Same strict pattern the background uses when pruning. `startsWith`
      // would also admit a malformed key, which then renders as "Invalid Date".
      const keys = Object.keys(items).filter((k) => /^data_\d{4}_\d{2}_\d{2}$/.test(k)).sort().reverse();
      resolve(keys.map((k) => ({ key: k, data: items[k] })));
    });
  });
}

// Aggregate the most recent up-to-7 days of data into a single { domains,
// categories, totalSeconds, byDay } shape that the existing renderers can
// consume without modification.
//
// - domains: union; seconds summed; category fields taken from the most-recent
//   visit (highest lastVisit) so a re-categorized domain shows its latest label.
// - categories: derived from the aggregated domains (so the totals stay
//   internally consistent).
// - totalSeconds: sum across days.
// - byDay: ordered oldest → newest, filled with zero-time placeholders for any
//   day in the 7-day window that has no stored data, so the UI strip is
//   always 7 rows.
async function loadWeekData() {
  const all = await loadAllKeys();
  const byKey = Object.fromEntries(all.map((e) => [e.key, e.data || {}]));

  // One definition of "the last 7 days", shared with the history panel.
  const byDay = buildDayWindow(byKey);

  const aggregated = { domains: {}, categories: {}, totalSeconds: 0, byDay };

  for (const { key } of byDay) {
    const data = byKey[key];
    if (!data) continue;
    for (const d of Object.values(data.domains || {})) {
      const acc = aggregated.domains[d.hostname] || {
        url: d.url, hostname: d.hostname, title: "", seconds: 0,
        category: d.category, categoryIcon: d.categoryIcon, categoryColor: d.categoryColor,
        lastVisit: 0,
      };
      acc.seconds += d.seconds || 0;
      if ((d.lastVisit || 0) >= (acc.lastVisit || 0)) {
        acc.category      = d.category;
        acc.categoryIcon  = d.categoryIcon;
        acc.categoryColor = d.categoryColor;
        acc.title         = d.title || acc.title;
        acc.url           = d.url || acc.url;
        acc.lastVisit     = d.lastVisit;
      }
      aggregated.domains[d.hostname] = acc;
    }
  }

  // Recompute categories + totals from the aggregated domains so the numbers
  // stay consistent (avoids double-counting if a domain's category changed
  // mid-week).
  for (const d of Object.values(aggregated.domains)) {
    // Fall back the same way the background does, so a record missing its
    // category lands in "Other" rather than creating a literal "undefined"
    // bucket that then renders as a category name.
    const cat = d.category || "Other";
    if (!aggregated.categories[cat]) {
      aggregated.categories[cat] = {
        name: cat, icon: d.categoryIcon || "🌐",
        color: d.categoryColor || "#7F8C8D", seconds: 0,
      };
    }
    aggregated.categories[cat].seconds += d.seconds;
    aggregated.totalSeconds += d.seconds;
  }

  return aggregated;
}

// ─── Render helpers ───────────────────────────────────────────────────────────

function renderCategories(data) {
  const container = document.getElementById("category-list");
  const cats = Object.values(data.categories).sort((a, b) => b.seconds - a.seconds);
  const total = data.totalSeconds || 1;

  if (cats.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">📊</div>
        <div class="empty-text">No browsing data yet</div>
        <div class="empty-sub">Start browsing to see your stats</div>
      </div>`;
    return;
  }

  container.innerHTML = cats.map((cat) => {
    const pct        = Math.round((cat.seconds / total) * 100);
    const sitesInCat = Object.values(data.domains)
      .filter((d) => d.category === cat.name)
      .sort((a, b) => b.seconds - a.seconds);
    const topSites   = sitesInCat.slice(0, 5);

    const topSitesHtml = topSites.map((site) => `
      <div class="cat-top-site">
        <img class="cat-top-favicon"
          src="${getFaviconUrl(site.hostname, 16)}"
          alt="" />
        <span class="cat-top-hostname">${escapeHtml(site.hostname)}</span>
        <span class="cat-top-time">${formatDuration(site.seconds)}</span>
      </div>`).join("");

    return `
      <div class="category-card">
        <div class="category-header">
          <div class="category-name">
            <span class="category-icon">${escapeHtml(cat.icon)}</span>
            <span>${escapeHtml(cat.name)}</span>
          </div>
          <span class="category-time">${formatDuration(cat.seconds)}</span>
        </div>
        <div class="progress-bar">
          <div class="progress-fill" style="width:${pct}%; background:${safeColor(cat.color)};"></div>
        </div>
        <div class="category-meta">
          <span>${pct}% of browsing time</span>
          <span>${sitesInCat.length} site${sitesInCat.length !== 1 ? "s" : ""}</span>
        </div>
        ${topSites.length ? `<div class="cat-top-sites">${topSitesHtml}</div>` : ""}
      </div>`;
  }).join("");
}

function renderSites(data, filter = "") {
  const container = document.getElementById("site-list");
  let sites = Object.values(data.domains).sort((a, b) => b.seconds - a.seconds);

  if (filter) {
    const q = filter.toLowerCase();
    // Every field is optional-guarded: a domain record written by an older
    // version (or mid-categorization) can lack `category`, and an unguarded
    // .toLowerCase() there threw and blanked the whole list while typing.
    sites = sites.filter(
      (s) => (s.hostname || "").toLowerCase().includes(q)
        || (s.title || "").toLowerCase().includes(q)
        || (s.category || "").toLowerCase().includes(q)
    );
  }

  if (sites.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">🌐</div>
        <div class="empty-text">${filter ? "No matching sites" : "No sites visited yet"}</div>
      </div>`;
    return;
  }

  container.innerHTML = sites.map((site) => {
    const favicon = getFaviconUrl(site.hostname);
    return `
      <div class="site-row">
        <img class="site-favicon" src="${favicon}" alt="" />
        <div class="site-favicon-placeholder" style="display:none;">${escapeHtml(site.categoryIcon || "🌐")}</div>
        <div class="site-info">
          <div class="site-hostname">${escapeHtml(site.hostname)}</div>
          ${site.title ? `<div class="site-title">${escapeHtml(site.title)}</div>` : ""}
        </div>
        <div class="site-right">
          <span class="site-time">${formatDuration(site.seconds)}</span>
          <span class="site-category-badge" style="background:${safeColor(site.categoryColor)};">
            ${escapeHtml(site.categoryIcon || "🌐")} ${escapeHtml(site.category)}
          </span>
        </div>
      </div>`;
  }).join("");
}

function renderByDay(byDay) {
  const container = document.getElementById("day-breakdown");
  if (!byDay || !byDay.length) { container.innerHTML = ""; return; }

  const max = Math.max(...byDay.map((d) => d.totalSeconds), 1);
  const todayLocal = new Date();
  todayLocal.setHours(0, 0, 0, 0);

  container.innerHTML = byDay.map((d) => {
    const date = d.date;
    const isToday = date.getFullYear() === todayLocal.getFullYear()
      && date.getMonth()    === todayLocal.getMonth()
      && date.getDate()     === todayLocal.getDate();
    const label = isToday ? "Today" : date.toLocaleDateString("en-US", { weekday: "short", day: "numeric" });
    const pct = Math.round((d.totalSeconds / max) * 100);
    return `
      <div class="day-row${isToday ? " is-today" : ""}">
        <span class="day-label">${escapeHtml(label)}</span>
        <div class="day-bar"><div class="day-bar-fill" style="width:${pct}%;"></div></div>
        <span class="day-time">${formatDurationShort(d.totalSeconds)}</span>
      </div>`;
  }).join("");
}

function renderSummary(data) {
  document.getElementById("total-time").textContent = formatDurationShort(data.totalSeconds || 0);
  document.getElementById("site-count").textContent = Object.keys(data.domains).length;

  const cats = Object.values(data.categories).sort((a, b) => b.seconds - a.seconds);
  if (cats.length > 0) {
    document.getElementById("top-category").textContent = cats[0].icon + " " + cats[0].name;
  } else {
    document.getElementById("top-category").textContent = "—";
  }
}

// Both mutations of today's record are delegated to the service worker.
//
// The popup used to write data_YYYY_MM_DD itself, which raced the worker:
// withStorageLock only serialises writes issued INSIDE the worker, so a flush
// already in flight — it awaits categorization, which can take seconds — would
// read the record before the popup's write and save it back afterwards. The
// visible symptoms were an excluded site reappearing, and "Clear today's data"
// appearing to succeed while the data came straight back.
async function excludeAndClearDomain(hostname) {
  const res = await chrome.runtime.sendMessage({ type: "EXCLUDE_AND_CLEAR", hostname });
  if (!res?.ok) throw new Error(res?.error || "exclude failed");
  Logger.info(LOG, `Excluded and cleared tracking for: ${hostname}`);
}

async function clearTodayData() {
  const res = await chrome.runtime.sendMessage({ type: "CLEAR_TODAY" });
  if (!res?.ok) throw new Error(res?.error || "clear failed");
  Logger.info(LOG, "Cleared today's browsing data");
}

// `refresh` is an optional callback (typically applyPeriod) the exclude
// button calls after mutating today's data, so the categories/sites views
// re-render against the currently selected period (today vs 7 days) instead
// of always dumping today-only data into a week-mode UI.
async function renderCurrentPage(data, refresh) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab || !tab.url || tab.url.startsWith("chrome-extension://")) return;

    const hostname   = new URL(tab.url).hostname.replace(/^www\./, "");
    const settings   = await loadSettings();
    // The entry that covers this site — itself or a parent domain — so the
    // unlock button removes the entry that is actually doing the excluding.
    const excludedEntry = excludedBy(hostname, settings.excludedDomains);
    const isExcluded = excludedEntry !== null;

    const stored   = data.domains[hostname];
    const category = stored
      ? { name: stored.category, icon: stored.categoryIcon, color: stored.categoryColor }
      : categorizeUrl(tab.url);

    const el  = document.getElementById("current-page");
    const btn = document.getElementById("block-current-btn");

    document.getElementById("current-url-text").textContent          = hostname;
    document.getElementById("current-category-badge").textContent    = `${category.icon || "🌐"} ${category.name}`;
    el.style.display = "flex";

    function applyExcludedState() {
      el.classList.add("is-excluded");
      document.querySelector(".current-label").textContent = "Excluded:";
      btn.textContent = "🔓";
      btn.title       = `Remove ${excludedBy(hostname, settings.excludedDomains) || hostname} from exclusion list`;
      btn.onclick     = async () => {
        const s       = await loadSettings();
        const entry   = excludedBy(hostname, s.excludedDomains) || hostname;
        const updated = s.excludedDomains.filter((d) => d !== entry);
        await saveExcludedDomains(updated);
        renderExclusionList(updated, data);
        applyActiveState();
        Logger.info(LOG, `Removed ${entry} from exclusion list`);
      };
    }

    function applyActiveState() {
      el.classList.remove("is-excluded");
      document.querySelector(".current-label").textContent = "Now:";
      btn.textContent = "🚫";
      btn.title       = "Exclude this site and clear its tracking data";
      btn.onclick     = async () => {
        await excludeAndClearDomain(hostname);
        // Re-render against whichever period is on screen rather than dumping
        // today-only data into the views (which would briefly mismatch the
        // 7-day toggle state until storage.onChanged caught up).
        if (refresh) await refresh();
        const s = await loadSettings();
        renderExclusionList(s.excludedDomains, data);
        applyExcludedState();
      };
    }

    isExcluded ? applyExcludedState() : applyActiveState();
  } catch (e) {}
}

// ─── Settings ─────────────────────────────────────────────────────────────────

const EXCLUDED_DOMAINS_KEY = "excluded_domains";

async function loadSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get(
      [Logger.CONFIG_KEY, "force_cloudfront", EXCLUDED_DOMAINS_KEY, "emailReportFreq", "reportEmail"],
      (result) => {
        // "none" is a legacy value from the version that had a "No email"
        // option; frequency is now daily/weekly only and an empty email is
        // what turns reports off.
        const freq = result["emailReportFreq"];
        resolve({
          debugLog:        result[Logger.CONFIG_KEY]?.enabled === true,
          forceCloudFront: result["force_cloudfront"] === true,
          excludedDomains: result[EXCLUDED_DOMAINS_KEY] || [],
          emailReportFreq: freq === "weekly" ? "weekly" : "daily",
          reportEmail:     typeof result["reportEmail"] === "string" ? result["reportEmail"] : ""
        });
      }
    );
  });
}

async function saveExcludedDomains(domains) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [EXCLUDED_DOMAINS_KEY]: domains }, resolve);
  });
}

function renderExclusionList(domains, data) {
  const container = document.getElementById("exclusion-list");
  if (domains.length === 0) {
    container.innerHTML = `<div class="exclusion-empty">No domains excluded yet</div>`;
    return;
  }
  container.innerHTML = domains.map((domain) => `
    <div class="exclusion-item">
      <span class="exclusion-item-domain">${escapeHtml(domain)}</span>
      <button class="exclusion-remove-btn" data-domain="${escapeHtml(domain)}" title="Remove">✕</button>
    </div>
  `).join("");

  container.querySelectorAll(".exclusion-remove-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      // By value, not position: the list is re-read from storage here, and if
      // it changed since this row was drawn, an index would remove a
      // different domain from the one the user clicked.
      const domain   = btn.dataset.domain;
      const settings = await loadSettings();
      const updated  = settings.excludedDomains.filter((d) => d !== domain);
      await saveExcludedDomains(updated);
      renderExclusionList(updated, data);
      await renderCurrentPage(data);
      Logger.info(LOG, `Removed excluded domain: ${domain}`);
    });
  });
}

// Shows where verification stands. Without this, a saved-but-unconfirmed
// address looks identical to a working one and the user waits for mail that
// is never going to arrive.
async function paintReportStatus() {
  const el = document.getElementById("report-status");
  if (!el) return;
  const stored = await new Promise((resolve) =>
    chrome.storage.local.get(["report_state", "reportEmail"], resolve));
  const email = (stored.reportEmail || "").trim();
  const state = stored.report_state || {};

  el.classList.remove("is-ok", "is-pending", "is-off");
  if (!email) {
    el.textContent = "Reports are off. Add an address to turn them on.";
    el.classList.add("is-off");
  } else if (state.subscribedEmail === email && state.status === "verified") {
    el.textContent = "Address confirmed — reports are on.";
    el.classList.add("is-ok");
  } else if (state.subscribedEmail === email && state.status === "pending") {
    el.textContent = "Waiting for you to confirm the link we emailed.";
    el.classList.add("is-pending");
  } else {
    el.textContent = "Not confirmed yet — save the address to send a new link.";
    el.classList.add("is-pending");
  }
}

async function renderSettings(data) {
  const settings = await loadSettings();
  document.getElementById("setting-debug-log").checked = settings.debugLog;
  document.getElementById("setting-force-cf").checked  = settings.forceCloudFront;
  document.getElementById("report-email").value        = settings.reportEmail;
  document.getElementById("report-msg").textContent    = "";
  // Frequency is a segmented control, not a <select> — reflect it by class.
  document.getElementById("report-freq")
    .querySelectorAll(".toggle-btn")
    .forEach((btn) => {
      const on = btn.dataset.freq === settings.emailReportFreq;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-checked", String(on));
    });
  renderExclusionList(settings.excludedDomains, data);
  await paintReportStatus();
  paintTestReportControl();
}

// The test-report row is shown only when this build talks to the dev backend.
//
// Gated on the resolved endpoint rather than a build flag, because what matters
// is which backend would receive the report — and that is set by the same
// _CF_HOST substitution the build already performs and verify-build.mjs already
// checks. A production zip resolves to the production host, so the row stays
// hidden there even though the markup ships.
function paintTestReportControl() {
  const row = document.getElementById("test-report-row");
  if (!row) return;
  const base = (typeof getCFConfig === "function" && getCFConfig()?.reportBase) || "";
  const isDev = /^https:\/\/dev\./.test(base);
  row.classList.toggle("hidden", !isDev);
}

// Takes the gap-filled window from buildDayWindow (oldest first), NOT the raw
// list of stored keys. It used to take the latter and draw a column only for
// days storage happened to hold, so the axis silently changed width and a quiet
// day was indistinguishable from a missing one.
function renderHistoryGraph(days) {
  const container = document.getElementById("history-graph-container");
  if (!container) return;

  if (!days || days.length === 0) {
    container.innerHTML = "";
    return;
  }

  // Seed with 0 so a window of entirely empty days yields 0 rather than
  // -Infinity, which would make every height NaN.
  const maxSeconds = Math.max(0, ...days.map(d => d.totalSeconds || 0));

  let barsHtml = '';
  let labelsHtml = '';

  days.forEach((dayData) => {
    const { date, data, isToday, present } = dayData;
    const label = isToday ? "Today" : date.toLocaleDateString("en-US", { weekday: "short" });

    const total = data.totalSeconds || 0;
    const heightPct = maxSeconds > 0 ? (total / maxSeconds) * 100 : 0;
    
    // Sort on `seconds` — the key the stored category records actually use.
    // This read `.time`, which is undefined, so every comparison was NaN and
    // the sort silently did nothing.
    const cats = Object.entries(data.categories || {}).sort((a, b) => (b[1].seconds || 0) - (a[1].seconds || 0));

    let segmentsHtml = '';
    cats.forEach(([, catData]) => {
      const segPct = total > 0 ? ((catData.seconds || 0) / total) * 100 : 0;
      if (segPct > 0) {
        segmentsHtml += `<div class="graph-segment" style="height: ${segPct}%; background-color: ${safeColor(catData.color)};"></div>`;
      }
    });

    // An absent day still gets a column, drawn as a flat stub and marked so it
    // reads as "nothing here" rather than as a day that was never offered.
    const tooltip = present
      ? `${label}: ${formatDurationShort(total)}`
      : `${label}: no activity recorded`;
    barsHtml += `
      <div class="graph-col${present ? "" : " is-empty"}" style="height: ${Math.max(heightPct, 2)}%;">
        ${segmentsHtml}
        <div class="graph-tooltip">${escapeHtml(tooltip)}</div>
      </div>
    `;
    labelsHtml += `<div class="graph-label">${label}</div>`;
  });

  container.innerHTML = `
    <div class="graph-bars">${barsHtml}</div>
    <div class="graph-labels">${labelsHtml}</div>
  `;
}

async function renderHistory() {
  const all = await loadAllKeys();
  const byKey = Object.fromEntries(all.map((e) => [e.key, e.data || {}]));
  const days = buildDayWindow(byKey);
  const container = document.getElementById("history-list");

  renderHistoryGraph(days);

  // Newest first for the list; the graph reads oldest-to-newest left-to-right.
  // No empty state: the window always has HISTORY_DAYS rows, and saying "no
  // activity recorded" on each of them is more honest than "No history
  // available", which previously appeared whenever storage was empty and read
  // as though data had been lost rather than never collected.
  container.innerHTML = days.slice().reverse().map(({ date, data, isToday, present }) => {
    const label = isToday
      ? "Today"
      : date.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });

    if (!present) {
      return `
        <div class="history-day is-empty">
          <span class="history-day-date">${escapeHtml(label)}</span>
          <span class="history-day-stats">No activity recorded</span>
        </div>`;
    }

    const sitesCount = Object.keys(data.domains || {}).length;
    return `
      <div class="history-day">
        <span class="history-day-date">${escapeHtml(label)}</span>
        <span class="history-day-stats">${formatDurationShort(data.totalSeconds || 0)} · ${sitesCount} site${sitesCount !== 1 ? "s" : ""}</span>
      </div>`;
  }).join("");
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function init() {
  await Logger.init();

  const manifest = chrome.runtime.getManifest();
  document.getElementById("footer-version").textContent = `SecureView v${manifest.version}`;

  // Delegated favicon error handler. MV3 CSP blocks inline onerror handlers,
  // so we listen on the capture phase (error events don't bubble).
  document.body.addEventListener("error", (e) => {
    const img = e.target;
    if (!img || img.tagName !== "IMG") return;
    img.style.display = "none";
    if (img.classList.contains("site-favicon")) {
      const placeholder = img.nextElementSibling;
      if (placeholder && placeholder.classList.contains("site-favicon-placeholder")) {
        placeholder.style.display = "flex";
      }
    }
  }, true);

  // ── Period state ──────────────────────────────────────────────────────────
  // todayData is always today's storage record — it backs the "Now: …"
  // indicator and the exclude/clear flow, both of which must only mutate
  // today regardless of which period the user is viewing.
  // displayData is what the summary / categories / sites views render against.
  let period      = "today";
  let todayData   = await loadTodayData();
  let displayData = todayData;

  async function applyPeriod() {
    const dateLabel  = document.getElementById("today-date");
    const breakdown  = document.getElementById("day-breakdown");
    const searchVal  = document.getElementById("search-input").value.trim();

    if (period === "week") {
      displayData = await loadWeekData();
      dateLabel.textContent = getWeekRangeLabel();
      renderByDay(displayData.byDay);
      breakdown.classList.remove("hidden");
    } else {
      displayData = todayData;
      dateLabel.textContent = getTodayLabel();
      breakdown.classList.add("hidden");
    }

    renderSummary(displayData);
    renderCategories(displayData);
    renderSites(displayData, searchVal);
    await renderCurrentPage(todayData, applyPeriod);
  }

  Logger.info(LOG, `Popup opened: ${Object.keys(todayData.domains).length} sites, ${todayData.totalSeconds}s total`);
  await applyPeriod();

  // Period toggle wiring
  const periodToday = document.getElementById("period-today");
  const periodWeek  = document.getElementById("period-week");
  periodToday.addEventListener("click", async () => {
    if (period === "today") return;
    period = "today";
    periodToday.classList.add("active");
    periodWeek.classList.remove("active");
    await applyPeriod();
  });
  periodWeek.addEventListener("click", async () => {
    if (period === "week") return;
    period = "week";
    periodWeek.classList.add("active");
    periodToday.classList.remove("active");
    await applyPeriod();
  });

  // View toggle
  const btnCats = document.getElementById("btn-categories");
  const btnSites = document.getElementById("btn-sites");
  const viewCats = document.getElementById("view-categories");
  const viewSites = document.getElementById("view-sites");

  btnCats.addEventListener("click", () => {
    btnCats.classList.add("active");
    btnSites.classList.remove("active");
    viewCats.classList.remove("hidden");
    viewSites.classList.add("hidden");
  });

  btnSites.addEventListener("click", () => {
    btnSites.classList.add("active");
    btnCats.classList.remove("active");
    viewSites.classList.remove("hidden");
    viewCats.classList.add("hidden");
  });

  // Search
  document.getElementById("search-input").addEventListener("input", (e) => {
    renderSites(displayData, e.target.value.trim());
  });

  // Clear today
  document.getElementById("clear-btn").addEventListener("click", async () => {
    if (!confirm("Clear today's browsing data?")) return;
    try {
      await clearTodayData();
      location.reload();
    } catch (e) {
      Logger.warn(LOG, "Clear failed", e?.message);
      alert("Could not clear today's data. Please try again.");
    }
  });

  // Dev-only test report. The button is hidden on production builds; the
  // handler is harmless there anyway because the worker refuses the message.
  const testReportBtn = document.getElementById("test-report-btn");
  if (testReportBtn) {
    testReportBtn.addEventListener("click", async () => {
      const msg = document.getElementById("test-report-msg");
      const say = (text, kind) => {
        if (!msg) return;
        msg.textContent = text;
        msg.classList.remove("is-ok", "is-pending");
        if (kind) msg.classList.add(kind);
      };
      testReportBtn.disabled = true;
      say("Sending…", "is-pending");
      const res = await chrome.runtime.sendMessage({ type: "SEND_TEST_REPORT" }).catch(() => null);
      // Each outcome says what to do about it, rather than a generic failure.
      const outcomes = {
        sent: ["Sent — check your inbox.", "is-ok"],
        duplicate: ["Already sent today's report. One per window; try again tomorrow.", "is-pending"],
        not_verified: ["Confirm the email address first.", "is-pending"],
        no_email: ["Add an email address first.", "is-pending"],
        nothing_tracked: ["Nothing tracked today yet — browse a little first.", "is-pending"],
        not_dev: ["Only available in dev builds.", "is-pending"],
      };
      const [text, kind] = outcomes[res?.status] || ["Could not send. See the console.", null];
      say(text, kind);
      testReportBtn.disabled = false;
    });
  }

  // History
  document.getElementById("history-btn").addEventListener("click", async () => {
    Logger.debug(LOG, "History panel opened");
    await renderHistory();
    document.getElementById("history-overlay").classList.remove("hidden");
  });

  document.getElementById("close-history").addEventListener("click", () => {
    document.getElementById("history-overlay").classList.add("hidden");
  });

  document.getElementById("settings-btn").addEventListener("click", async () => {
    // Settings overlay's exclude-list mutators operate on today's data.
    await renderSettings(todayData);
    document.getElementById("settings-overlay").classList.remove("hidden");
  });

  document.getElementById("close-settings").addEventListener("click", () => {
    document.getElementById("settings-overlay").classList.add("hidden");
  });

  // ── Email report preferences ────────────────────────────────────────────
  // Stored locally only. Nothing reads these off the device yet — the backend
  // report endpoint was removed along with the login flow.
  //
  // Both controls save themselves: the frequency toggle on click, the address
  // once it parses as valid. There is no save button, so an address that never
  // becomes valid is simply never written — the inline message is the only
  // signal the user gets, which is why it distinguishes "typing" from "wrong".
  const reportEmailInput = document.getElementById("report-email");
  const reportFreqGroup  = document.getElementById("report-freq");
  const reportMsg        = document.getElementById("report-msg");
  const EMAIL_SAVE_DEBOUNCE_MS = 600;

  let _msgTimer = null;
  function setReportMsg(text, kind) {
    clearTimeout(_msgTimer);
    reportMsg.textContent = text;
    reportMsg.classList.toggle("is-error", kind === "error");
    reportMsg.classList.toggle("is-ok", kind === "ok");
    if (kind === "ok") _msgTimer = setTimeout(() => setReportMsg("", null), 2500);
  }

  function currentFreq() {
    const active = reportFreqGroup.querySelector(".toggle-btn.active");
    return active?.dataset.freq === "weekly" ? "weekly" : "daily";
  }

  function paintFreq(freq) {
    reportFreqGroup.querySelectorAll(".toggle-btn").forEach((btn) => {
      const on = btn.dataset.freq === freq;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-checked", String(on));
    });
  }

  async function persistReportPrefs(email, freq) {
    await new Promise((resolve) =>
      chrome.storage.local.set({ reportEmail: email, emailReportFreq: freq }, resolve)
    );
    Logger.info(LOG, `Report preferences saved (frequency: ${freq}, email ${email ? "set" : "cleared"})`);
  }

  // Writes only when the address is usable. An empty field is a legitimate
  // "reports off" state and saves; a malformed one reports the problem and
  // leaves whatever was last stored untouched.
  // `subscribe: false` saves the text without asking the backend to mail it.
  //
  // The debounced save runs 600ms after the last keystroke, which is mid-typing
  // as often as not — and plenty of half-typed addresses are valid ones. Pausing
  // at "name@gmail.co" on the way to ".com" sent a confirmation email to a
  // stranger at a different domain. Only a deliberate act (Enter, or leaving the
  // field) sends mail now.
  async function saveEmail({ silent = false, subscribe = true } = {}) {
    const email = reportEmailInput.value.trim();
    if (email && !EMAIL_RE.test(email)) {
      if (!silent) setReportMsg("Not a valid email address yet.", "error");
      return false;
    }
    try {
      await persistReportPrefs(email, currentFreq());
      // A deliberate change away from a subscribed address (Enter or leaving
      // the field — never the debounced mid-typing save) deletes the old
      // subscription on the backend, instead of leaving it stored there.
      if (subscribe) {
        const prior = await new Promise((resolve) =>
          chrome.storage.local.get(["report_state"], (r) => resolve(r.report_state || {})));
        if (prior.subscribedEmail && prior.subscribedEmail !== email) {
          await chrome.runtime.sendMessage({ type: "FORGET_REPORT_EMAIL" }).catch(() => null);
        }
      }
      if (!email) {
        setReportMsg("Saved — reports off.", "ok");
        await paintReportStatus();
        return true;
      }
      // Saving an address is not consent to email it. Ask the background to
      // start verification; nothing is ever sent until the link in that mail is
      // clicked. It goes through the worker because the worker owns this
      // install's client id and the host permission for the endpoint.
      //
      // Only when the address actually CHANGED, though. Three events save this
      // field — debounced typing, blur, and Enter — so one edit used to request
      // verification twice, which sent two emails and burned two of the three
      // daily allowance. The backend now reuses a live token so both links
      // work, but there is no reason to send the second email at all.
      const already = await new Promise((resolve) =>
        chrome.storage.local.get(["report_state"], (r) => resolve(r.report_state || {})));
      if (already.subscribedEmail === email &&
          (already.status === "pending" || already.status === "verified")) {
        setReportMsg(already.status === "verified"
          ? "Saved — already confirmed."
          : "Saved — confirmation email already sent.", "ok");
        await paintReportStatus();
        return true;
      }

      if (!subscribe) {
        setReportMsg("Press Enter to send the confirmation email.", "ok");
        await paintReportStatus();
        return true;
      }

      setReportMsg("Saved. Sending a confirmation email…", "ok");
      const res = await chrome.runtime
        .sendMessage({ type: "SUBSCRIBE_REPORT_EMAIL", email })
        .catch(() => null);
      if (res?.status === "pending") {
        setReportMsg("Check your inbox and confirm the address.", "ok");
      } else if (res?.status === "verified") {
        setReportMsg("Confirmed — reports are on.", "ok");
      } else {
        setReportMsg("Saved, but the confirmation email could not be sent.", "error");
      }
      await paintReportStatus();
      return true;
    } catch (e) {
      setReportMsg("Could not save. Please try again.", "error");
      Logger.warn(LOG, "Failed to save report preferences", e?.message);
      return false;
    }
  }

  // Debounced so a save doesn't fire on every keystroke mid-address. While the
  // user is still typing, a not-yet-valid value stays quiet rather than
  // flashing an error at them character by character.
  let _emailTimer = null;
  reportEmailInput.addEventListener("input", () => {
    clearTimeout(_emailTimer);
    setReportMsg("", null);
    _emailTimer = setTimeout(() => saveEmail({ silent: true, subscribe: false }), EMAIL_SAVE_DEBOUNCE_MS);
  });

  // Leaving the field or pressing Enter commits immediately, and here a
  // malformed address is worth calling out — the user is done editing.
  reportEmailInput.addEventListener("blur", () => {
    clearTimeout(_emailTimer);
    saveEmail();
  });
  reportEmailInput.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    clearTimeout(_emailTimer);
    saveEmail();
  });

  reportFreqGroup.addEventListener("click", async (e) => {
    const btn = e.target.closest(".toggle-btn");
    if (!btn || btn.classList.contains("active")) return;
    const freq = btn.dataset.freq === "weekly" ? "weekly" : "daily";
    paintFreq(freq);
    // Persist the stored address, not whatever half-typed text is in the box,
    // so switching frequency can never write a malformed address.
    const { reportEmail } = await loadSettings();
    try {
      await persistReportPrefs(reportEmail, freq);
      setReportMsg(`Saved — ${freq}.`, "ok");
    } catch (err) {
      setReportMsg("Could not save. Please try again.", "error");
      Logger.warn(LOG, "Failed to save report frequency", err?.message);
    }
  });

  document.getElementById("setting-debug-log").addEventListener("change", (e) => {
    const enabled = e.target.checked;
    chrome.storage.local.set({ [Logger.CONFIG_KEY]: { enabled } });
    Logger.setEnabled(enabled);
    Logger.info(LOG, `Debug logging ${enabled ? "enabled" : "disabled"} via settings`);
  });

  document.getElementById("setting-force-cf").addEventListener("change", (e) => {
    const enabled = e.target.checked;
    chrome.storage.local.set({ force_cloudfront: enabled });
    Logger.info(LOG, `Force CloudFront ${enabled ? "enabled" : "disabled"} via settings`);
  });

  document.getElementById("exclusion-add-btn").addEventListener("click", async () => {
    const input = document.getElementById("exclusion-input");
    // Reduced to exactly what the tracker compares against: a bare hostname
    // with no scheme, path, port or leading "www.". The tracker strips "www."
    // before it looks a site up, so an entry saved as "www.example.com" — or
    // with a port — could never match and silently excluded nothing.
    const raw = input.value.trim().toLowerCase()
      .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
      .replace(/[/?#].*$/, "")
      .replace(/^[^@]*@/, "")
      .replace(/:\d+$/, "")
      .replace(/^www\./, "")
      .replace(/\.$/, "");
    if (!raw || /\s/.test(raw)) return;
    const settings = await loadSettings();
    if (settings.excludedDomains.includes(raw)) {
      input.value = "";
      return;
    }
    // Through the worker, like the 🚫 button: it adds the entry AND purges the
    // site (and its subdomains) from every stored day and the category cache.
    // Adding it here directly only appended to the list, so a site excluded
    // from Settings kept showing in the 7-day view.
    try {
      await excludeAndClearDomain(raw);
    } catch (e) {
      Logger.warn(LOG, `Exclude via worker failed, saving the entry only: ${e?.message}`);
      await saveExcludedDomains([...settings.excludedDomains, raw]);
    }
    const updated = (await loadSettings()).excludedDomains;
    renderExclusionList(updated, todayData);
    await applyPeriod();
    await renderCurrentPage(todayData, applyPeriod);
    Logger.info(LOG, `Added excluded domain: ${raw}`);
    input.value = "";
  });

  document.getElementById("exclusion-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") document.getElementById("exclusion-add-btn").click();
  });

  // Live-refresh: pick up category / title / time updates the background
  // writes to storage. Today-mode listens to today's key; week-mode listens to
  // every data_* key change (rare in practice — only today is mutated unless
  // pruning runs).
  const todayKey = getTodayKey();
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== "local") return;
    const dataKeysChanged = Object.keys(changes).some((k) => /^data_\d{4}_\d{2}_\d{2}$/.test(k));
    if (!dataKeysChanged) return;

    // Always refresh today's snapshot — it backs the "Now: …" indicator and
    // exclude/clear actions regardless of which period is on screen.
    if (todayKey in changes && changes[todayKey].newValue) {
      todayData = changes[todayKey].newValue;
    }

    Logger.debug(LOG, "Storage updated — refreshing display");
    await applyPeriod();
  });
}

document.addEventListener("DOMContentLoaded", init);
