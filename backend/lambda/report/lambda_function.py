"""SecureView email reports — subscribe, confirm, send, unsubscribe.

An endpoint that emails content to an address is a spam relay unless it is
built not to be, so the whole design here is about that:

  * Nothing is ever emailed to an address that has not confirmed a link sent to
    it. Subscribing is not consent; clicking the link is.
  * The report body is RENDERED HERE from a constrained payload. The client
    sends hostnames and second counts, never markup and never prose, so there
    is no text an attacker can put in front of a recipient.
  * Every call after subscribe must present the client secret stored on the
    row. Without it the answer is the same whether or not the address is
    subscribed, so the endpoint cannot be used to test whether someone uses
    SecureView.
  * Verification emails are rate limited per address, because the abuse worth
    worrying about is not "attacker reads a report" but "attacker makes us mail
    a stranger repeatedly".

WHAT IS STORED. One row per address: the address, whether it is confirmed, the
client secret, the confirmation token, and the id of the last window sent for
each frequency. Report contents are never stored — they are rendered, sent, and
dropped. Unconfirmed rows expire by TTL so an abandoned subscription does not
linger.
"""

import base64
import hmac
import html
import json
import logging
import os
import re
import secrets
import time
from urllib.parse import urlencode

import boto3
from botocore.exceptions import ClientError

log = logging.getLogger()
log.setLevel(logging.INFO)

_region = os.environ.get("AWS_REGION", "ap-southeast-2")
_ddb = boto3.client("dynamodb", region_name=_region)
_ses = boto3.client("sesv2", region_name=_region)

TABLE = os.environ["SUBSCRIBERS_TABLE"]
SENDER = os.environ["REPORT_SENDER"]            # e.g. SecureView <reports@websaleem.com>
SITE_BASE = os.environ["SITE_BASE_URL"].rstrip("/")   # for confirm/unsubscribe links

# info@ is a send-only address: nothing reads the replies. Saying so in the mail
# matters more than it looks — a recipient with a question about unexpected mail
# will otherwise reply and hear nothing, which is exactly how legitimate mail
# starts getting reported as spam. Point them at the form that is monitored.
SUPPORT_URL = f"{SITE_BASE}/contact-support.html"

# Links and artwork for the report email. The logo is served by the same site
# the links point at, so a dev report shows the dev site's copy and nothing in
# the mail reaches for a third-party host. It is a small file made for email
# (website/images/email-logo.png) — the site's own icon.png is 2 MB.
LOGO_URL = f"{SITE_BASE}/images/email-logo.png"
PRIVACY_URL = f"{SITE_BASE}/privacy.html"
TERMS_URL = f"{SITE_BASE}/terms.html"
# The beta listing for the dev environment, the public one otherwise — the same
# split the website's own "Add to Chrome" buttons make.
_STORE_ID = ("hiopfkjjakmgoodhldhppaokdaceilbd" if "//dev." in SITE_BASE
             else "ojhmodiiehcingcnhlglenenoemmegim")
INSTALL_URL = os.environ.get("STORE_URL") or f"https://chromewebstore.google.com/detail/{_STORE_ID}"
NO_REPLY_NOTE = ("This address is not monitored — replies are not read. "
                 f'Questions go to <a href="{SUPPORT_URL}">Contact Support</a>.')
NO_REPLY_NOTE_TEXT = ("This address is not monitored — replies are not read. "
                      f"Questions: {SUPPORT_URL}")

# An unconfirmed row is a stranger's address we were asked to mail once. Keep it
# only as long as the link is useful.
CONFIRM_TTL_SECONDS = 7 * 24 * 3600

# How long a confirmation link keeps SAYING "confirmed" after it was used.
#
# Mail clients and corporate link scanners fetch every URL in a message before
# a human ever clicks it. That fetch consumes the token, so the user's own click
# arrived at a link that had already been spent and was told "Link not valid" —
# while their subscription was in fact live. For this long after a link is used,
# re-fetching it re-renders the success page instead of an error. It grants no
# capability: the page confirms an address that is already confirmed, and shows
# nothing about who it belongs to.
CONFIRMED_LINK_GRACE_SECONDS = 7 * 24 * 3600

# How long a CONFIRMED subscription lives without a report being sent.
#
# Confirmed rows used to have no expiry at all, so an install that was
# uninstalled, or whose user simply cleared the address, left the email, its
# client secret and its unsubscribe token in the table forever. The TTL is
# pushed forward on confirmation and on every report sent; only the owning
# install can do either, so a stranger cannot shorten or extend it.
VERIFIED_IDLE_TTL_SECONDS = 90 * 24 * 3600

# Verification emails per address per day. The point is not to stop one person
# subscribing twice; it is to stop an address being mailed over and over by
# someone who does not own it.
MAX_VERIFY_EMAILS_PER_DAY = 3

# Reports per address per day. Daily plus weekly on a Monday is two; a third is
# already a sign something is retrying in a loop.
MAX_REPORTS_PER_DAY = 4

# Verification emails per day across ALL addresses.
#
# The per-address limit stops one person being mailed repeatedly; it does nothing
# about one caller naming a different stranger each time. The WAF allows 300
# requests per 5 minutes per IP, so without this a single address could push
# tens of thousands of unsolicited "confirm your address" emails a day through
# our SES identity. Real demand is a handful a day; past this, something is
# abusing the endpoint and the right response is to stop mailing.
MAX_VERIFY_EMAILS_GLOBAL_PER_DAY = int(os.environ.get("MAX_VERIFY_EMAILS_GLOBAL_PER_DAY", "300"))

# The reserved key the global counter lives under. Not a valid address (no @),
# so it can never collide with a subscriber row, and it carries no token, so the
# confirm/unsubscribe scans cannot match it.
GLOBAL_COUNTER_KEY = "#verify-global"

# Deliberately not RFC 5322. Rejecting the shapes that are definitely not
# addresses is the goal; SES is the real arbiter of deliverability.
EMAIL_RE = re.compile(r"^[^\s@,;:<>\"]{1,64}@[^\s@.,;:<>\"]+(\.[^\s@.,;:<>\"]+)+$")

# Category labels the classifier can produce. The report groups by these, and
# anything else is folded into "Other" rather than rendered — the client sends
# this field, so it is not trusted to be one of them.
KNOWN_CATEGORIES = {
    "News & Media", "Social Media", "Shopping", "Technology",
    "Finance & Banking", "Education", "Entertainment",
    "Government", "Health & Fitness", "Travel", "Sports",
    "Food & Dining", "Productivity", "Gaming",
    "Adult Content", "Malware / Phishing", "Personal",
    "Jobs & Careers", "Business", "Real Estate",
    "Arts & Design", "Automotive", "Science & Nature",
    "Religion & Spirituality", "Telecommunications",
    "Utilities & Energy", "Other",
    # The extension's built-in rules label banks "Finance"; only the AI
    # classifier says "Finance & Banking". Without this entry every bank matched
    # by the local rules was folded into "Other" in the email.
    "Finance",
}

# One colour per category for the bars and dots in the report, matching the
# popup where the two share a name. Anything missing falls back to grey.
CATEGORY_COLOURS = {
    "News & Media": "#E74C3C", "Social Media": "#3498DB", "Shopping": "#E67E22",
    "Technology": "#2ECC71", "Finance & Banking": "#27AE60", "Finance": "#27AE60",
    "Education": "#F39C12", "Entertainment": "#9B59B6", "Government": "#607D8B",
    "Health & Fitness": "#16A085", "Travel": "#1ABC9C", "Sports": "#FF9800",
    "Food & Dining": "#E57373", "Productivity": "#EC4899", "Gaming": "#C0392B",
    "Adult Content": "#B71C1C", "Malware / Phishing": "#D32F2F", "Personal": "#5D6D7E",
    "Jobs & Careers": "#5C6BC0", "Business": "#34495E", "Real Estate": "#795548",
    "Arts & Design": "#AB47BC", "Automotive": "#546E7A", "Science & Nature": "#43A047",
    "Religion & Spirituality": "#8D6E63", "Telecommunications": "#00ACC1",
    "Utilities & Energy": "#F1C40F", "Other": "#94A3B8",
}

# What a hostname may look like in a report. The client sends this field and it
# is rendered into mail, so it must not be able to carry prose: without this a
# "hostname" could be a 253-character sentence with a URL in it, sent from our
# domain. Lowercase DNS labels, IPv4, or a bracketed IPv6 literal — which is
# everything URL().hostname can produce — and nothing with a space or a slash.
HOSTNAME_RE = re.compile(r"^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)(?:\.(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?))*\.?$")
IPV6_HOST_RE = re.compile(r"^\[[0-9a-f:.]{2,45}\]$")
DAY_KEY_RE = re.compile(r"^data_\d{4}_\d{2}_\d{2}$")

MAX_DOMAINS_IN_EMAIL = 25
MAX_HOSTNAME_LEN = 253          # the DNS limit; anything longer is not a hostname
MAX_PAYLOAD_DOMAINS = 500       # a day of browsing is tens, not hundreds


# ─── helpers ─────────────────────────────────────────────────────────────────

def _resp(status, obj, content_type="application/json"):
    body = obj if isinstance(obj, str) else json.dumps(obj)
    return {
        "statusCode": status,
        # No Access-Control-Allow-Origin, matching /categorize: the only
        # legitimate caller is the extension's service worker, which holds host
        # permissions and is not subject to CORS. Sending "*" would let any page
        # drive these endpoints from a visitor's browser.
        "headers": {
            "Content-Type": content_type,
            # These responses carry a token in their URL or answer for one
            # install: never cache them, never leak the URL as a Referer, and
            # never let them be framed or sniffed into something else.
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
        },
        "body": body,
    }


def _html_page(title, heading, message):
    return _resp(200, f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>{html.escape(title)}</title>
<style>
 body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
         background: #f8fafc; color: #0f172a; display: flex; align-items: center;
         justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }}
 .card {{ background: #fff; border: 1px solid #e2e8f0; border-radius: 16px;
          padding: 40px; max-width: 460px; text-align: center; }}
 h1 {{ font-size: 20px; margin: 0 0 12px; }}
 p {{ color: #64748b; line-height: 1.6; margin: 0; font-size: 14px; }}
 a {{ color: #2563eb; }}
</style></head>
<body><div class="card">
<h1>{html.escape(heading)}</h1>
<p>{message}</p>
</div></body></html>""", content_type="text/html; charset=utf-8")


def _now():
    return int(time.time())


def _normalise_email(value):
    """Lowercase and strip. Case is not significant for routing, and treating
    `A@x.com` and `a@x.com` as different rows would let one address hold several
    subscriptions and so several times the rate limit."""
    if not isinstance(value, str):
        return None
    email = value.strip().lower()
    if not EMAIL_RE.match(email) or len(email) > 254:
        return None
    return email


def _get_row(email):
    try:
        got = _ddb.get_item(TableName=TABLE, Key={"email": {"S": email}})
    except ClientError:
        log.exception(json.dumps({"event": "ddb_get_failed"}))
        raise
    return got.get("Item")


def _same_secret(stored, supplied):
    """Constant-time equality for two client secrets, False unless both are real.

    Two failure modes this exists to close, both of which turned /status into a
    way to test whether a stranger's address is subscribed:

      * hmac.compare_digest("", "") is True. A confirmed row has no
        pendingClientId, so a request that simply OMITTED clientId matched it
        and was told "verified".
      * compare_digest raises TypeError on non-ASCII str. A subscriber's row
        reached the comparison and returned 500; an unknown address never got
        that far and returned 200.

    Comparing bytes removes the second; refusing empties removes the first.
    """
    if not isinstance(stored, str) or not isinstance(supplied, str):
        return False
    if not stored or not supplied:
        return False
    return hmac.compare_digest(stored.encode("utf-8"), supplied.encode("utf-8"))


def _secret_matches(row, client_id):
    """Constant-time comparison of the client secret.

    The secret is what separates "the extension that subscribed this address"
    from "someone guessing addresses", so it is compared without leaking
    length or prefix through timing.
    """
    return _same_secret((row.get("clientId") or {}).get("S", ""), client_id)


def _day_bucket(ts=None):
    """The UTC day a rate-limit counter belongs to.

    UTC deliberately, unlike the report windows themselves: this is an abuse
    counter, not something a user sees, and it must not reset twice a year when
    the sender's clocks change.
    """
    return time.strftime("%Y-%m-%d", time.gmtime(ts or _now()))


def _bump_counter(email, field, limit):
    """Increment a per-day counter, refusing past `limit`.

    The conditional update is what makes this a limit rather than a suggestion:
    two concurrent requests cannot both read 2, both write 3, and both send.
    """
    bucket = _day_bucket()
    try:
        _ddb.update_item(
            TableName=TABLE,
            Key={"email": {"S": email}},
            UpdateExpression="SET #b = :bucket, #c = if_not_exists(#c, :zero) + :one",
            ConditionExpression=(
                "attribute_not_exists(#b) OR #b <> :bucket OR "
                "attribute_not_exists(#c) OR #c < :limit"
            ),
            ExpressionAttributeNames={"#b": f"{field}Day", "#c": field},
            ExpressionAttributeValues={
                ":bucket": {"S": bucket},
                ":zero": {"N": "0"},
                ":one": {"N": "1"},
                ":limit": {"N": str(limit)},
            },
        )
        return True
    except _ddb.exceptions.ConditionalCheckFailedException:
        return False


def _refund_counter(email, field):
    """Give back one unit of today's counter, after a later check refused.

    Conditional on the bucket still being today and the count above zero, so
    a refund can never make the counter negative or touch yesterday's count.
    """
    try:
        _ddb.update_item(
            TableName=TABLE,
            Key={"email": {"S": email}},
            UpdateExpression="SET #c = #c - :one",
            ConditionExpression="#b = :bucket AND #c > :zero",
            ExpressionAttributeNames={"#b": f"{field}Day", "#c": field},
            ExpressionAttributeValues={":bucket": {"S": _day_bucket()},
                                       ":zero": {"N": "0"}, ":one": {"N": "1"}},
        )
    except _ddb.exceptions.ConditionalCheckFailedException:
        pass


def _reset_counter_if_new_day(email, field):
    """Zero a counter whose day bucket has rolled over.

    _bump_counter's condition allows the write when the bucket differs, but the
    stored count would then be carried forward; this resets it first so the new
    day starts at zero.
    """
    bucket = _day_bucket()
    try:
        _ddb.update_item(
            TableName=TABLE,
            Key={"email": {"S": email}},
            UpdateExpression="SET #b = :bucket, #c = :zero",
            ConditionExpression="attribute_exists(#b) AND #b <> :bucket",
            ExpressionAttributeNames={"#b": f"{field}Day", "#c": field},
            ExpressionAttributeValues={":bucket": {"S": bucket}, ":zero": {"N": "0"}},
        )
    except _ddb.exceptions.ConditionalCheckFailedException:
        pass


# ─── rendering ───────────────────────────────────────────────────────────────

def _fmt_duration(seconds):
    seconds = int(seconds)
    h, m = seconds // 3600, (seconds % 3600) // 60
    if h and m:
        return f"{h}h {m}m"
    if h:
        return f"{h}h"
    if m:
        return f"{m}m"
    return f"{seconds}s"


def _pretty_day(day_key):
    """`data_2026_11_08` -> `8 Nov 2026`, or the raw key if it is malformed."""
    m = re.match(r"^data_(\d{4})_(\d{2})_(\d{2})$", day_key or "")
    if not m:
        return ""
    y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
    months = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun",
              "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    if not 1 <= mo <= 12:
        return ""
    return f"{d} {months[mo]} {y}"


def _sanitise_report(payload):
    """Reduce the client's payload to the few typed values the email needs.

    Everything that reaches the rendered email passes through here. Hostnames
    are length-capped and escaped at render time, seconds are coerced to
    non-negative integers, and categories must be on the known list. The client
    cannot contribute a string that is rendered as anything but text in a table
    cell.
    """
    if not isinstance(payload, dict):
        return None

    frequency = payload.get("frequency")
    if frequency not in ("daily", "weekly"):
        return None

    window_id = payload.get("windowId")
    if not isinstance(window_id, str) or not re.match(r"^(daily|weekly):data_\d{4}_\d{2}_\d{2}$", window_id):
        return None
    if not window_id.startswith(f"{frequency}:"):
        return None

    def _int(value, lo=0, hi=10 ** 9):
        try:
            n = int(value)
        except (TypeError, ValueError, OverflowError):
            # OverflowError: JSON 1e999 parses to float infinity.
            return 0
        return max(lo, min(hi, n))

    raw_domains = payload.get("domains")
    if not isinstance(raw_domains, list) or len(raw_domains) > MAX_PAYLOAD_DOMAINS:
        raw_domains = raw_domains[:MAX_PAYLOAD_DOMAINS] if isinstance(raw_domains, list) else []

    domains = []
    for d in raw_domains:
        if not isinstance(d, dict):
            continue
        host = d.get("hostname")
        if not isinstance(host, str):
            continue
        host = host.strip().lower()
        if not host or len(host) > MAX_HOSTNAME_LEN:
            continue
        if not (HOSTNAME_RE.match(host) or IPV6_HOST_RE.match(host)):
            # Not a hostname, so not rendered. Dropped rather than cleaned up:
            # there is no honest way to turn a sentence into a site.
            continue
        category = d.get("category")
        if category not in KNOWN_CATEGORIES:
            category = "Other"
        domains.append({
            "hostname": host,
            "seconds": _int(d.get("seconds")),
            "category": category,
        })

    domains.sort(key=lambda d: d["seconds"], reverse=True)

    # The client sends only its top sites — production's WAF refuses bodies over
    # 8 KB, which a full week of browsing exceeds — so the per-category totals
    # and the site count can no longer be recomputed from the rows and are taken
    # from the payload instead. They are still not free text: category names
    # must be on the list and every figure is a clamped integer, so the worst a
    # client can do is misstate its own numbers to its own inbox.
    row_categories = {}
    for d in domains:
        row_categories[d["category"]] = row_categories.get(d["category"], 0) + d["seconds"]

    categories = {}
    raw_categories = payload.get("categories")
    if isinstance(raw_categories, dict):
        for name, secs in raw_categories.items():
            if name in KNOWN_CATEGORIES:
                categories[name] = _int(secs)
    # Never report a category as smaller than the rows actually shown for it.
    for name, secs in row_categories.items():
        categories[name] = max(categories.get(name, 0), secs)
    categories = {k: v for k, v in categories.items() if v > 0}
    total = sum(categories.values())

    site_count = max(_int(payload.get("siteCount"), 0, 100000), len(domains))

    # The period comes from the window id, which has already been validated,
    # unless the payload names well-formed day keys of its own. These used to be
    # passed through as arbitrary strings and landed in the SUBJECT line.
    window_day = window_id.split(":", 1)[1]
    start_day = payload.get("startDay")
    end_day = payload.get("endDay")
    if not (isinstance(start_day, str) and DAY_KEY_RE.match(start_day)):
        start_day = window_day
    if not (isinstance(end_day, str) and DAY_KEY_RE.match(end_day)):
        end_day = start_day

    days_covered = _int(payload.get("daysCovered"), 1, 31) or (7 if frequency == "weekly" else 1)
    days_present = min(_int(payload.get("daysPresent"), 0, 31), days_covered)

    return {
        "frequency": frequency,
        "windowId": window_id,
        "startDay": start_day,
        "endDay": end_day,
        "siteCount": site_count,
        "daysCovered": days_covered,
        "daysPresent": days_present,
        "totalSeconds": total,
        "categories": categories,
        "domains": domains,
    }


def _pct(part, whole):
    return int(round(100.0 * part / whole)) if whole > 0 else 0


def _render_email(report, unsub_url):
    """The report as (subject, html, text).

    HTML for mail, not for a browser: tables for layout, every style inline,
    widths as attributes, colours as six-digit hex. Outlook renders with Word's
    engine and Gmail strips <style> in several contexts, so anything cleverer
    than this arrives broken for somebody. The only image is the logo, and the
    mail reads correctly with images blocked — which is the default in many
    clients.

    Everything interpolated below is either a number computed here, a category
    name from the fixed list, or a hostname that passed HOSTNAME_RE, and is
    escaped regardless.
    """
    freq = "Daily" if report["frequency"] == "daily" else "Weekly"
    start, end = report["startDay"], report["endDay"]
    period = _pretty_day(start) if start == end else f"{_pretty_day(start)} – {_pretty_day(end)}"
    esc = html.escape

    total = report["totalSeconds"]
    sites = report["siteCount"]
    cats = sorted(report["categories"].items(), key=lambda kv: -kv[1])
    top_cat = cats[0][0] if cats else "—"
    year = time.strftime("%Y", time.gmtime())

    font = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"

    missing = report["daysCovered"] - report["daysPresent"]
    caveat = ""
    if missing > 0:
        # Said plainly rather than omitted: a smaller total with no explanation
        # reads as lost time.
        caveat = f"""
        <tr><td style="padding:0 24px 8px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr><td bgcolor="#FFFBEB" style="background:#FFFBEB;border:1px solid #FDE68A;border-radius:10px;padding:12px 16px;font-family:{font};font-size:13px;line-height:1.5;color:#92400E;">
              No activity was recorded on {missing} of the {report["daysCovered"]} days in this period.
            </td></tr>
          </table>
        </td></tr>"""

    def stat(label, value, width, last=False, nowrap=True):
        # Widths are uneven on purpose: the category name is the long one, and
        # at phone width three equal tiles wrapped "7h 35m" onto two lines.
        pad = "0" if last else "0 8px 0 0"
        wrap = "white-space:nowrap;" if nowrap else ""
        return f"""
              <td width="{width}%" valign="top" style="padding:{pad};">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                  <tr><td bgcolor="#F1F5F9" style="background:#F1F5F9;border-radius:12px;padding:14px 12px;font-family:{font};">
                    <div style="font-size:10px;letter-spacing:0.5px;text-transform:uppercase;color:#64748B;white-space:nowrap;">{label}</div>
                    <div style="font-size:18px;line-height:1.3;font-weight:700;color:#0F172A;padding-top:4px;{wrap}">{value}</div>
                  </td></tr>
                </table>
              </td>"""

    # ── By category: a name, a share, and a bar drawn with two table cells ──
    cat_rows = ""
    for name, secs in cats:
        colour = CATEGORY_COLOURS.get(name, "#94A3B8")
        pct = _pct(secs, total)
        # At least a sliver, so a small category still shows a bar.
        fill = max(2, min(100, pct))
        rest = 100 - fill
        rest_cell = (f'<td width="{rest}%" bgcolor="#E2E8F0" style="background:#E2E8F0;'
                     f'font-size:0;line-height:0;height:8px;">&nbsp;</td>') if rest > 0 else ""
        cat_rows += f"""
            <tr>
              <td style="padding:10px 0 4px;font-family:{font};font-size:14px;color:#0F172A;">
                <span style="color:{colour};font-size:14px;">&#9679;</span>&nbsp; {esc(name)}
              </td>
              <td align="right" style="padding:10px 0 4px;font-family:{font};font-size:14px;color:#0F172A;white-space:nowrap;">
                <strong>{_fmt_duration(secs)}</strong> <span style="color:#94A3B8;font-size:12px;">&nbsp;{pct}%</span>
              </td>
            </tr>
            <tr><td colspan="2" style="padding:0 0 6px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-radius:4px;overflow:hidden;">
                <tr>
                  <td width="{fill}%" bgcolor="{colour}" style="background:{colour};font-size:0;line-height:0;height:8px;">&nbsp;</td>
                  {rest_cell}
                </tr>
              </table>
            </td></tr>"""
    if not cat_rows:
        cat_rows = (f'<tr><td style="padding:12px 0;font-family:{font};font-size:14px;'
                    f'color:#64748B;">Nothing tracked in this period.</td></tr>')

    # ── Top sites: rank, site and category, time ───────────────────────────
    shown_domains = report["domains"][:MAX_DOMAINS_IN_EMAIL]
    dom_rows = ""
    for i, d in enumerate(shown_domains, 1):
        colour = CATEGORY_COLOURS.get(d["category"], "#94A3B8")
        border = "" if i == len(shown_domains) else "border-bottom:1px solid #F1F5F9;"
        dom_rows += f"""
            <tr>
              <td width="28" valign="top" style="{border}padding:11px 0;font-family:{font};font-size:12px;color:#94A3B8;">{i}</td>
              <td valign="top" style="{border}padding:10px 8px 10px 0;font-family:{font};">
                <div style="font-size:14px;color:#0F172A;font-weight:600;word-break:break-all;">{esc(d["hostname"])}</div>
                <div style="font-size:12px;color:#64748B;padding-top:2px;"><span style="color:{colour};">&#9679;</span> {esc(d["category"])}</div>
              </td>
              <td align="right" valign="top" style="{border}padding:11px 0;font-family:{font};font-size:14px;color:#0F172A;font-weight:600;white-space:nowrap;">{_fmt_duration(d["seconds"])}</td>
            </tr>"""
    if not dom_rows:
        dom_rows = (f'<tr><td style="padding:12px 0;font-family:{font};font-size:14px;'
                    f'color:#64748B;">No sites tracked in this period.</td></tr>')

    shown = len(shown_domains)
    more = sites - shown
    more_note = ""
    if more > 0:
        more_note = (f'<tr><td colspan="3" style="padding:12px 0 0;font-family:{font};font-size:13px;'
                     f'color:#64748B;">and {more} more site{"s" if more != 1 else ""}.</td></tr>')

    def heading(text):
        return (f'<tr><td style="padding:24px 24px 4px;font-family:{font};font-size:12px;'
                f'letter-spacing:0.8px;text-transform:uppercase;font-weight:700;color:#2563EB;">{text}</td></tr>')

    preheader = (f"{_fmt_duration(total)} across {sites} site{'s' if sites != 1 else ''}"
                 f"{' — mostly ' + top_cat if cats else ''}.")

    html_body = f"""<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light" />
<meta name="supported-color-schemes" content="light" />
<title>SecureView {freq} Report</title>
</head>
<body style="margin:0;padding:0;background:#EEF2F7;" bgcolor="#EEF2F7">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#EEF2F7;font-size:1px;line-height:1px;">{esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#EEF2F7" style="background:#EEF2F7;">
  <tr><td align="center" style="padding:32px 12px;">

    <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;">

      <!-- Header -->
      <tr><td bgcolor="#2563EB" style="background:#2563EB;border-radius:16px 16px 0 0;font-size:0;line-height:0;height:6px;">&nbsp;</td></tr>
      <tr><td align="center" bgcolor="#FFFFFF" style="background:#FFFFFF;padding:28px 32px 22px;border-bottom:1px solid #E2E8F0;">
        <a href="{esc(SITE_BASE)}" style="text-decoration:none;">
          <img src="{esc(LOGO_URL)}" width="108" height="90" alt="SecureView" style="display:block;border:0;outline:none;width:108px;height:90px;margin:0 auto;font-family:{font};font-size:20px;font-weight:700;color:#1D4ED8;" />
        </a>
        <div style="font-family:{font};font-size:22px;line-height:1.3;font-weight:700;color:#0F172A;padding-top:16px;">Your {freq} Report</div>
        <div style="font-family:{font};font-size:14px;line-height:1.4;color:#2563EB;padding-top:4px;">{esc(period)}</div>
      </td></tr>

      <!-- Body -->
      <tr><td bgcolor="#FFFFFF" style="background:#FFFFFF;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">

          <tr><td style="padding:28px 24px 20px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr>{stat("Active time", _fmt_duration(total), 30)}{stat("Sites", sites, 22)}{stat("Top category", esc(top_cat), 48, last=True, nowrap=False)}
              </tr>
            </table>
          </td></tr>
          {caveat}

          {heading("Time by category")}
          <tr><td style="padding:4px 24px 8px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">{cat_rows}
            </table>
          </td></tr>

          {heading("Top sites")}
          <tr><td style="padding:4px 24px 28px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">{dom_rows}
              {more_note}
            </table>
          </td></tr>

          <!-- Install -->
          <tr><td style="padding:0 24px 32px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr><td align="center" bgcolor="#EFF6FF" style="background:#EFF6FF;border-radius:12px;padding:20px 16px;font-family:{font};">
                <div style="font-size:14px;line-height:1.5;color:#1E3A8A;padding-bottom:12px;">Using another computer? Get SecureView there too.</div>
                <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center">
                  <tr><td align="center" bgcolor="#2563EB" style="background:#2563EB;border-radius:8px;">
                    <a href="{esc(INSTALL_URL)}" style="display:inline-block;padding:11px 22px;font-family:{font};font-size:14px;font-weight:600;color:#FFFFFF;text-decoration:none;">Install SecureView for Chrome</a>
                  </td></tr>
                </table>
              </td></tr>
            </table>
          </td></tr>

        </table>
      </td></tr>

      <!-- Footer -->
      <tr><td align="center" bgcolor="#F8FAFC" style="background:#F8FAFC;border-top:1px solid #E2E8F0;border-radius:0 0 16px 16px;padding:22px 32px 26px;font-family:{font};font-size:12px;line-height:1.7;color:#64748B;">
        <a href="{esc(INSTALL_URL)}" style="color:#2563EB;text-decoration:none;">Install</a>
        &nbsp;&middot;&nbsp;
        <a href="{esc(PRIVACY_URL)}" style="color:#2563EB;text-decoration:none;">Privacy Policy</a>
        &nbsp;&middot;&nbsp;
        <a href="{esc(TERMS_URL)}" style="color:#2563EB;text-decoration:none;">Terms</a>
        &nbsp;&middot;&nbsp;
        <a href="{esc(SUPPORT_URL)}" style="color:#2563EB;text-decoration:none;">Support</a>
        <div style="padding-top:12px;">
          You are receiving this because you confirmed this address for SecureView reports.
          <a href="{esc(unsub_url)}" style="color:#64748B;text-decoration:underline;">Unsubscribe</a>.
        </div>
        <div>This address is not monitored — replies are not read.</div>
        <div style="padding-top:12px;color:#94A3B8;">&copy; {year} SecureView. All rights reserved.</div>
      </td></tr>

    </table>

  </td></tr>
</table>
</body></html>"""

    text_lines = [
        f"SecureView {freq} Report — {period}",
        "",
        f"Total tracked time: {_fmt_duration(total)} across {sites} site{'s' if sites != 1 else ''}.",
    ]
    if missing > 0:
        text_lines.append(f"No activity recorded on {missing} of {report['daysCovered']} days.")
    text_lines += ["", "By category:"]
    for name, secs in sorted(report["categories"].items(), key=lambda kv: -kv[1]):
        text_lines.append(f"  {name}: {_fmt_duration(secs)}")
    text_lines += ["", "Top sites:"]
    for d in report["domains"][:MAX_DOMAINS_IN_EMAIL]:
        text_lines.append(f"  {d['hostname']} ({d['category']}): {_fmt_duration(d['seconds'])}")
    if more > 0:
        text_lines.append(f"  and {more} more site{'s' if more != 1 else ''}.")
    text_lines += [
        "",
        f"Install SecureView: {INSTALL_URL}",
        f"Privacy Policy: {PRIVACY_URL}",
        f"Unsubscribe: {unsub_url}",
        NO_REPLY_NOTE_TEXT,
        "",
        f"(c) {year} SecureView. All rights reserved.",
    ]

    subject = f"SecureView {freq} Report — {period}"
    return subject, html_body, "\n".join(text_lines)


def _send_email(to_address, subject, html_body, text_body):
    _ses.send_email(
        FromEmailAddress=SENDER,
        Destination={"ToAddresses": [to_address]},
        Content={
            "Simple": {
                "Subject": {"Data": subject, "Charset": "UTF-8"},
                "Body": {
                    "Html": {"Data": html_body, "Charset": "UTF-8"},
                    "Text": {"Data": text_body, "Charset": "UTF-8"},
                },
            }
        },
    )


# ─── routes ──────────────────────────────────────────────────────────────────

def _subscribe(body):
    """Start verification for an address. Consent is the click, not this call."""
    email = _normalise_email(body.get("email"))
    client_id = body.get("clientId")
    if not email or not isinstance(client_id, str) or not (16 <= len(client_id) <= 128):
        return _resp(400, {"error": "email and clientId are required"})

    now = _now()
    existing = _get_row(email)
    verified = bool(existing and (existing.get("verified") or {}).get("BOOL"))

    # Already confirmed for THIS install: there is nothing to verify, so nothing
    # is written and nothing is mailed. Re-saving a confirmed address used to
    # mint a fresh pending token and put a 7-day TTL back on the row — and since
    # the popup rightly showed "confirmed", nobody clicked the new link and the
    # subscription was deleted a week later with no error anywhere.
    #
    # Only the owning install gets this answer; anyone else falls through to the
    # same 202 as an unknown address.
    if verified and _secret_matches(existing, client_id):
        return _resp(200, {"status": "verified"})

    # REUSE a live token rather than minting a new one on every call, so every
    # email sent to an address for one install carries the same working link.
    # The popup can call this twice for one edit; minting each time made the
    # first email's link dead on arrival.
    reusable = None
    if existing:
        stored_token = (existing.get("confirmToken") or {}).get("S", "")
        expires = int((existing.get("confirmExpires") or {}).get("N", "0"))
        pending_for = (existing.get("pendingClientId") or {}).get("S", "")
        if stored_token and expires > now and _same_secret(pending_for, client_id):
            reusable = stored_token

    confirm_token = reusable or secrets.token_urlsafe(32)
    unsub_token = secrets.token_urlsafe(32)
    # A reused token keeps its original expiry, so a link nobody confirms cannot
    # be kept alive indefinitely by re-saving.
    if reusable:
        confirm_expires = int((existing.get("confirmExpires") or {}).get("N", "0"))
        log.info(json.dumps({"event": "reusing_pending_token"}))
    else:
        confirm_expires = now + CONFIRM_TTL_SECONDS

    # A confirmed address asked for by a DIFFERENT install is not re-pointed on
    # request; the owner of the mailbox has to confirm the new link.
    rebind = verified
    if rebind:
        log.info(json.dumps({"event": "subscribe_rebind_requires_confirm"}))

    set_parts = [
        "confirmToken = :t", "confirmExpires = :exp", "pendingClientId = :cid",
        "createdAt = if_not_exists(createdAt, :now)",
        "unsubToken = if_not_exists(unsubToken, :unsub)",
        "verified = if_not_exists(verified, :false)",
    ]
    values = {
        ":t": {"S": confirm_token},
        ":exp": {"N": str(confirm_expires)},
        ":cid": {"S": client_id},
        ":now": {"N": str(now)},
        ":unsub": {"S": unsub_token},
        ":false": {"BOOL": False},
    }
    names = None
    if not verified:
        # ONLY unconfirmed rows expire. Setting this unconditionally meant any
        # subscribe call — the user's own, or a stranger's who merely knew the
        # address — scheduled a confirmed subscription for deletion.
        set_parts.append("#ttl = :ttl")
        values[":ttl"] = {"N": str(confirm_expires)}
        names = {"#ttl": "ttl"}

    update = {
        "TableName": TABLE,
        "Key": {"email": {"S": email}},
        "UpdateExpression": "SET " + ", ".join(set_parts),
        "ExpressionAttributeValues": values,
    }
    if names:
        update["ExpressionAttributeNames"] = names

    _reset_counter_if_new_day(email, "verifySent")
    _ddb.update_item(**update)

    if not _bump_counter(email, "verifySent", MAX_VERIFY_EMAILS_PER_DAY):
        log.warning(json.dumps({"event": "verify_rate_limited"}))
        # Deliberately indistinguishable from success: whether an address has
        # hit its limit is not something a caller needs to learn.
        return _resp(202, {"status": "pending"})

    _reset_counter_if_new_day(GLOBAL_COUNTER_KEY, "verifySent")
    if not _bump_counter(GLOBAL_COUNTER_KEY, "verifySent", MAX_VERIFY_EMAILS_GLOBAL_PER_DAY):
        # Logged at ERROR: this is either abuse or real demand outgrowing the
        # cap, and both need a human to look.
        log.error(json.dumps({"event": "verify_global_cap_reached",
                              "cap": MAX_VERIFY_EMAILS_GLOBAL_PER_DAY}))
        # Nothing was mailed, so the address keeps its allowance. Without the
        # refund, a day on which someone exhausts the global cap also used up
        # every real user's three per-address sends.
        _refund_counter(email, "verifySent")
        return _resp(202, {"status": "pending"})

    confirm_url = f"{SITE_BASE}/report/confirm?{urlencode({'token': confirm_token})}"
    if rebind:
        # Said plainly, because confirming this hands the address to another
        # browser and stops reports from the one that had it.
        intro = ("This address already receives SecureView reports. A different browser has "
                 "asked to send them instead. Confirm only if you just set SecureView up "
                 "again yourself — otherwise ignore this email and nothing changes.")
    else:
        intro = ("Click below to start receiving browsing reports at this address. "
                 "If you did not ask for this, ignore this email — nothing will be sent.")
    _send_email(
        email,
        "Confirm your SecureView email reports",
        f"""<!DOCTYPE html><html><body style="font-family:-apple-system,sans-serif;padding:24px;color:#0f172a;">
<h1 style="font-size:18px;">Confirm your SecureView reports</h1>
<p style="font-size:14px;color:#334155;">{intro}</p>
<p><a href="{html.escape(confirm_url)}" style="display:inline-block;background:#2563eb;color:#fff;
padding:10px 18px;border-radius:8px;text-decoration:none;font-size:14px;">Confirm this address</a></p>
<p style="font-size:12px;color:#94a3b8;">This link expires in 7 days.<br />{NO_REPLY_NOTE}</p>
</body></html>""",
        f"Confirm your SecureView reports: {confirm_url}\n\n{intro}\n"
        f"This link expires in 7 days.\n\n{NO_REPLY_NOTE_TEXT}",
    )
    log.info(json.dumps({"event": "verification_sent"}))
    return _resp(202, {"status": "pending"})


def _confirmed_page():
    """The success page, shown for both the first use of a link and a re-fetch."""
    return _html_page("SecureView", "Address confirmed",
                      "Reports will arrive on the schedule you chose. "
                      "You can change or stop them from the SecureView popup at any time.")


def _confirm(params):
    token = (params.get("token") or [""])[0]
    if not token or len(token) > 128:
        return _html_page("SecureView", "Link not valid",
                          "This confirmation link is missing or malformed.")

    # A BARE FETCH MUST NOT CONFIRM.
    #
    # "Consent is the click" was not true while one GET was enough: mail clients
    # and corporate link scanners fetch every URL in a message, so a stranger
    # could subscribe someone else's address, let the victim's own scanner
    # "click" the link, and end up owning a confirmed subscription to a mailbox
    # they have never seen — and then send it mail. The emailed link now only
    # renders a button; the button's URL is what confirms. Same shape, and same
    # reason, as the unsubscribe link below.
    if (params.get("confirm") or [""])[0] != "1":
        link = f"{SITE_BASE}/report/confirm?{urlencode({'token': token, 'confirm': '1'})}"
        return _html_page(
            "SecureView", "Confirm this address?",
            "Confirm that you want SecureView to email browsing reports to this "
            f'address.<br /><br /><a href="{html.escape(link)}">Yes, send me reports</a>')

    # Scan is acceptable here: the table holds one row per subscriber, this runs
    # once per subscription, and indexing a single-use token would cost a GSI
    # for no benefit.
    found = None
    # Matches the live token OR one already spent, so a second fetch of the same
    # link can be answered honestly rather than as a failure.
    kwargs = {"TableName": TABLE,
              "FilterExpression": "confirmToken = :t OR confirmedToken = :t",
              "ExpressionAttributeValues": {":t": {"S": token}}}
    while True:
        page = _ddb.scan(**kwargs)
        for item in page.get("Items", []):
            found = item
            break
        if found or "LastEvaluatedKey" not in page:
            break
        kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]

    if not found:
        return _html_page("SecureView", "Link not valid",
                          "This link has already been used, or it expired.")

    # Already confirmed by an earlier fetch of THIS link — typically a prefetch
    # by the mail client, moments before the user clicked it themselves.
    already = (found.get("confirmedToken") or {}).get("S", "")
    verified = (found.get("verified") or {}).get("BOOL", False)
    if (verified and _same_secret(already, token)
            and int((found.get("confirmedUntil") or {}).get("N", "0")) > _now()):
        return _confirmed_page()

    # The scan also matches spent tokens now, so the live token is checked
    # explicitly rather than inferred from the row having been found.
    if not _same_secret((found.get("confirmToken") or {}).get("S", ""), token):
        return _html_page("SecureView", "Link not valid",
                          "This link has already been used, or it expired.")

    if int((found.get("confirmExpires") or {}).get("N", "0")) < _now():
        return _html_page("SecureView", "Link expired",
                          "Open SecureView and save your email again to get a new link.")

    email = found["email"]["S"]
    pending = (found.get("pendingClientId") or {}).get("S", "")
    _ddb.update_item(
        TableName=TABLE,
        Key={"email": {"S": email}},
        UpdateExpression=("SET verified = :true, clientId = :cid, "
                          "confirmedToken = :t, confirmedUntil = :until, #ttl = :ttl "
                          "REMOVE confirmToken, confirmExpires, pendingClientId"),
        ExpressionAttributeNames={"#ttl": "ttl"},
        ExpressionAttributeValues={":true": {"BOOL": True}, ":cid": {"S": pending},
                                   ":t": {"S": token},
                                   ":until": {"N": str(_now() + CONFIRMED_LINK_GRACE_SECONDS)},
                                   ":ttl": {"N": str(_now() + VERIFIED_IDLE_TTL_SECONDS)}},
    )
    log.info(json.dumps({"event": "address_confirmed"}))
    return _confirmed_page()


def _status(body):
    """Whether this install's address is confirmed.

    Requires the client secret, so the answer is only ever given to the install
    that subscribed. Without it the response is identical to an unknown
    address, which is what stops this being a way to test whether a given
    person uses SecureView.
    """
    email = _normalise_email(body.get("email"))
    client_id = body.get("clientId")
    if not email:
        return _resp(400, {"error": "email is required"})
    row = _get_row(email)
    if not row or not (_secret_matches(row, client_id)
                       or _same_secret((row.get("pendingClientId") or {}).get("S", ""), client_id)):
        return _resp(200, {"status": "unknown"})
    # "verified" only for the install that owns the row. An install that has
    # merely ASKED to take over a confirmed address matches on pendingClientId
    # and must be told pending, or it would believe it could send.
    verified = (row.get("verified") or {}).get("BOOL", False) and _secret_matches(row, client_id)
    return _resp(200, {"status": "verified" if verified else "pending"})


def _send(body):
    email = _normalise_email(body.get("email"))
    client_id = body.get("clientId")
    if not email:
        return _resp(400, {"error": "email is required"})

    report = _sanitise_report(body.get("report"))
    if not report:
        return _resp(400, {"error": "report payload is not valid"})

    row = _get_row(email)
    if not row or not _secret_matches(row, client_id):
        # Same answer as "not confirmed": no caller learns whether the address
        # is subscribed to anything.
        return _resp(200, {"status": "not_confirmed"})
    if not (row.get("verified") or {}).get("BOOL", False):
        return _resp(200, {"status": "not_confirmed"})

    # Send-once, keyed on the window rather than the time: a retry after a
    # service-worker restart, or two alarms in one morning, resolve to the same
    # id and cannot both send.
    sent_key = f"lastSent{report['frequency'].capitalize()}"
    if (row.get(sent_key) or {}).get("S") == report["windowId"]:
        return _resp(200, {"status": "duplicate"})

    _reset_counter_if_new_day(email, "reportsSent")
    if not _bump_counter(email, "reportsSent", MAX_REPORTS_PER_DAY):
        log.warning(json.dumps({"event": "report_rate_limited"}))
        return _resp(429, {"status": "rate_limited"})

    unsub_token = (row.get("unsubToken") or {}).get("S", "")
    unsub_url = f"{SITE_BASE}/report/unsubscribe?{urlencode({'token': unsub_token})}"
    subject, html_body, text_body = _render_email(report, unsub_url)

    try:
        _send_email(email, subject, html_body, text_body)
    except ClientError as exc:
        log.error(json.dumps({"event": "ses_send_failed",
                              "error_code": exc.response.get("Error", {}).get("Code")}))
        return _resp(502, {"status": "send_failed"})

    # Recorded only after SES accepted it, so a failed send can be retried.
    _ddb.update_item(
        TableName=TABLE,
        Key={"email": {"S": email}},
        UpdateExpression=f"SET {sent_key} = :w, lastSentAt = :now, #ttl = :ttl",
        ExpressionAttributeNames={"#ttl": "ttl"},
        ExpressionAttributeValues={":w": {"S": report["windowId"]}, ":now": {"N": str(_now())},
                                   ":ttl": {"N": str(_now() + VERIFIED_IDLE_TTL_SECONDS)}},
    )
    log.info(json.dumps({"event": "report_sent", "frequency": report["frequency"],
                         "domains": len(report["domains"]),
                         "total_seconds": report["totalSeconds"]}))
    return _resp(200, {"status": "sent"})


def _forget(body):
    """Delete this install's subscription, at the install's own request.

    Called by the extension when the user clears or replaces the address in
    Settings. Before this existed, only the emailed unsubscribe link removed a
    row, so "clear the address" stopped reports while leaving the address, its
    client secret and its unsubscribe token stored indefinitely.

    Authenticated by the client secret, like every call after subscribe. The
    answer is identical whatever happened, so it cannot be used to learn
    whether an address is subscribed.
    """
    email = _normalise_email(body.get("email"))
    client_id = body.get("clientId")
    if not email:
        return _resp(400, {"error": "email is required"})
    row = _get_row(email)
    if row:
        verified = (row.get("verified") or {}).get("BOOL", False)
        pending_for = (row.get("pendingClientId") or {}).get("S", "")
        if _secret_matches(row, client_id) or (not verified and _same_secret(pending_for, client_id)):
            # The owner, or the install that asked for a not-yet-confirmed row.
            _ddb.delete_item(TableName=TABLE, Key={"email": {"S": email}})
            log.info(json.dumps({"event": "forgotten"}))
        elif verified and _same_secret(pending_for, client_id):
            # An install that only asked to take over someone's confirmed
            # address withdraws the request; the owner's row is untouched.
            _ddb.update_item(
                TableName=TABLE,
                Key={"email": {"S": email}},
                UpdateExpression="REMOVE confirmToken, confirmExpires, pendingClientId",
            )
            log.info(json.dumps({"event": "takeover_withdrawn"}))
    return _resp(200, {"status": "forgotten"})


def _unsubscribe(params):
    token = (params.get("token") or [""])[0]
    if not token or len(token) > 128:
        return _html_page("SecureView", "Link not valid", "This unsubscribe link is malformed.")

    # A BARE FETCH MUST NOT UNSUBSCRIBE.
    #
    # Same cause as the confirmation link: mail clients and link scanners fetch
    # every URL in a message before a human sees it. This endpoint deleted the
    # subscription on that fetch, so reports could stop with nobody having
    # clicked anything, and nothing to show why. The emailed link now only
    # renders a button; the button's URL is what unsubscribes.
    #
    # Still a GET, so the signer's allowlist is unchanged. RFC 8058 one-click
    # unsubscribe would want a POST, which needs a signer and IAM change; this
    # fixes the silent-unsubscribe without touching the classifier's path.
    if (params.get("confirm") or [""])[0] != "1":
        link = f"{SITE_BASE}/report/unsubscribe?{urlencode({'token': token, 'confirm': '1'})}"
        return _html_page(
            "SecureView", "Stop these reports?",
            "Confirm that you want SecureView to stop emailing reports to this "
            f'address.<br /><br /><a href="{html.escape(link)}">Yes, unsubscribe</a>')

    found = None
    kwargs = {"TableName": TABLE,
              "FilterExpression": "unsubToken = :t",
              "ExpressionAttributeValues": {":t": {"S": token}}}
    while True:
        page = _ddb.scan(**kwargs)
        for item in page.get("Items", []):
            found = item
            break
        if found or "LastEvaluatedKey" not in page:
            break
        kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]

    # Already-unsubscribed and never-subscribed get the same page: an
    # unsubscribe link should not report whether an address was on a list.
    if found:
        _ddb.delete_item(TableName=TABLE, Key={"email": {"S": found["email"]["S"]}})
        log.info(json.dumps({"event": "unsubscribed"}))
    return _html_page("SecureView", "Unsubscribed",
                      "No further reports will be sent to this address. "
                      "Clear the email in the SecureView popup to stop it asking again.")


# ─── entry point ─────────────────────────────────────────────────────────────

def lambda_handler(event, context):
    request_id = getattr(context, "aws_request_id", "local")
    path = (event.get("path") or event.get("rawPath") or "").rstrip("/")
    method = (event.get("httpMethod") or "").upper()
    route = path.rsplit("/report", 1)[-1] or "/"

    log.info(json.dumps({"event": "request", "route": route, "method": method,
                         "request_id": request_id}))

    try:
        body = {}
        if method == "POST":
            # Require application/json on the POST routes, enforced here rather
            # than at the edge.
            #
            # The /categorize behaviour has a CloudFront function demanding
            # exactly this, but it cannot be reused on /report/*: the
            # confirmation and unsubscribe links are browser GETs and the guard
            # would reject them. So the check moves inside, where GET and POST
            # can be told apart.
            #
            # It matters for the same reason it did there. A cross-origin
            # no-cors fetch may only send a CORS-safelisted content type —
            # text/plain, multipart/form-data, x-www-form-urlencoded — never
            # application/json. Asking for it leaves no-cors mode, which forces
            # a preflight that fails because nothing here answers CORS. Without
            # this, any web page could make us mail a verification link to an
            # address of its choosing from a visitor's browser.
            headers = {k.lower(): v for k, v in (event.get("headers") or {}).items()}
            media_type = (headers.get("content-type") or "").split(";")[0].strip().lower()
            if media_type != "application/json":
                log.warning(json.dumps({"event": "rejected_media_type", "route": route}))
                return _resp(415, {"error": "content-type must be application/json"})

            raw = event.get("body") or "{}"
            if event.get("isBase64Encoded"):
                raw = base64.b64decode(raw).decode("utf-8", errors="replace")
            try:
                body = json.loads(raw)
            except json.JSONDecodeError:
                return _resp(400, {"error": "body must be JSON"})
            if not isinstance(body, dict):
                return _resp(400, {"error": "body must be a JSON object"})

        # API Gateway hands these over as a flat dict already; wrap each value in
        # a list so the route handlers can read them uniformly.
        raw_params = event.get("queryStringParameters") or {}
        params = {k: [v] for k, v in raw_params.items() if isinstance(v, str)}

        if method == "POST" and route == "/subscribe":
            return _subscribe(body)
        if method == "POST" and route == "/status":
            return _status(body)
        if method == "POST" and route == "/send":
            return _send(body)
        if method == "POST" and route == "/forget":
            return _forget(body)
        if method == "GET" and route == "/confirm":
            return _confirm(params)
        if method == "GET" and route == "/unsubscribe":
            return _unsubscribe(params)

        return _resp(404, {"error": "not found"})

    except Exception as exc:
        log.error(json.dumps({"event": "unhandled_exception", "request_id": request_id,
                              "error_type": type(exc).__name__, "error": str(exc)}))
        return _resp(500, {"error": "An internal error occurred"})
