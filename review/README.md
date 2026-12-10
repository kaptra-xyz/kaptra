# Kaptra token review

Checks new tokens before they are issued through Kaptra's pages (token factory
and launchpad) and keeps the list of tokens Kaptra's sites show as verified.
The chain is not involved: anyone can still create a token with the command
line, it just never gets the "verified by Kaptra" mark. Tokens the team blocks
are hidden on Kaptra's sites (owner's decision, 2026-12-08).

How an application goes:

1. The applicant fills in name, ticker, description, website, logo and a
   contact on the token page or the launchpad, with the wallet connected.
2. Rules (`src/checks.mjs`): other brands and tickers (also written with
   look-alike letters), state money, prohibited words, the website (exists,
   answers, not a parked page, not a social link), the domain's age from RDAP
   (under 3 months is a hard no, under 6 months a warning), the logo.
3. Claude (`src/ai.mjs`, needs `ANTHROPIC_API_KEY`) reads the application and
   the site, can open pages and search the web, and answers approve / review /
   reject with a risk score and a short note in Russian for the team.
4. Auto mode: a red rule or an AI "reject" rejects, an AI "approve" with low
   risk and no warnings approves, everything else waits for a person.
   Manual mode: everything waits. The team decides on `https://tokens.<domain>/admin/`.
5. Once approved, the page lets the applicant issue the token. When a token
   with that ticker and name, created by that wallet, appears on the chain it
   is added to the verified list.

Team wallets (admin page, Settings) are approved at once as "official". The
admin page also adds existing tokens by hand (official / verified) or hides
one (blocked).

Run: `bash deploy/server-review.sh install kaptra.xyz`, then `ai-key`.
Tests: `npm test`.

## Ad slots on the explorer

`src/ads.mjs`: the banner under the explorer's header and the "Sponsored" line by its search.
Managed on the admin page, tab «Реклама»: advertisers (their website goes through the same
checks as a token's, then a person marks them verified) and ads (place, EN/ES/RU text and
button, https link to the advertiser's own site, picture for the banner, dates, weight, on/off).
Promises of profit and forbidden words are refused. While no ad is live in a place, it shows
Kaptra's own projects (launchpad, games, newest verified tokens); a checkbox turns that off.

Public: `GET /api/review/ads` (cached 60 s, rebuilt at most every 15 s) and
`GET /api/review/ad-image/<id>`. No ad network scripts, no cookies, no click tracking.
