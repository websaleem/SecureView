# Security policy

SecureView handles browsing history, so security and privacy reports are very
welcome.

## Reporting a vulnerability

Please report privately, not in a public issue or pull request:

- **Preferred:** use GitHub's private reporting form at
  <https://github.com/websaleem/SecureView/security/advisories/new>.
- **Or:** use the support form at <https://secureview.websaleem.com/contact-support.html>.

Include what you found, how to reproduce it, and what it would let someone do.
You should hear back within a week. Please give us a reasonable chance to ship a
fix before you disclose publicly.

## Scope

- The Chrome extension in `chrome/`
- The backend in `backend/` and `infra/` (classifier, report mail, edge signer)
- The website in `website/`

Out of scope: reports that need a compromised device or browser profile,
volumetric denial of service, and findings in third-party services we don't
control (Chrome, AWS, Google).

## Supported versions

Only the latest version on the Chrome Web Store (and the beta listing) gets
fixes.
