# Automatic IP bans for intrusion attempts

`deploy/server-guard.sh` installs fail2ban with Kaptra's rules. Run it as root on
every server; running it again is safe:

```bash
bash deploy/server-guard.sh            # install / update
bash deploy/server-guard.sh status     # who is banned now
bash deploy/server-guard.sh test       # who today's logs would trigger (bans nothing)
bash deploy/server-guard.sh unban IP   # lift a ban
bash deploy/server-guard.sh allow IP   # never ban this address
```

## Rules

| Rule | Trigger | Ban |
|---|---|---|
| kaptra-scan | one request for a typical hole: `/.env`, `/.git/`, `wp-login`, `phpmyadmin`, `*.php`, `/cgi-bin/`, `../` etc. (the site has none of these) | 1 day |
| kaptra-admin | 6 wrong admin keys in 10 minutes (`tokens.<domain>/admin`, 401/429 responses) | 1 day |
| kaptra-flood | 300 requests over the nginx limit (30/s) in one minute | 15 minutes |
| kaptra-faucet | 20 requests over the faucet limit in 10 minutes | 1 hour |
| sshd | 5 failed SSH logins in 10 minutes | 1 day |
| recidive | 3 bans in a day | 1 week, all ports |

A repeat ban of the same address lasts twice as long as the previous one (up to 4 weeks).

## How a ban works behind Cloudflare

Visitors come through Cloudflare, so a firewall ban of their IP would do nothing:
the connection comes from a Cloudflare address. nginx knows the real IP
(`CF-Connecting-IP`, see `deploy/server-domain.sh`), so a banned address gets a
`deny` line in `/etc/nginx/kaptra-bans.conf` and receives 403 on every site name.
The firewall also closes 80/443 to it for requests that bypass Cloudflare.

Never banned: the server itself, connected and persistent peers (other
validators), Cloudflare ranges and every address in `/etc/kaptra/guard-allow.txt`
(add your own addresses with `allow`).

## Optional: ban at Cloudflare too

A banned address then never reaches the server.

1. Cloudflare → My Profile → API Tokens → Create Token → Custom token. Permission: **Zone → Firewall Services → Edit** for your zone.
2. Zone ID: Cloudflare → your domain → Overview, bottom right.
3. On the server: `bash deploy/server-guard.sh cloudflare <token> <Zone ID>`.

Bans appear in Cloudflare → Security → WAF → Tools (IP Access Rules) tagged
`kaptra-guard` and are removed when the ban expires. Log:
`/var/log/kaptra-guard-cloudflare.log`.

## Optional: a Cloudflare WAF rule for scanners

Security → WAF → Custom rules → Create rule, action Block, expression:

```
(lower(http.request.uri.path) contains "/.env") or (lower(http.request.uri.path) contains "/.git") or (lower(http.request.uri.path) contains ".php") or (lower(http.request.uri.path) contains "wp-") or (lower(http.request.uri.path) contains "xmlrpc") or (lower(http.request.uri.path) contains "phpmyadmin") or (lower(http.request.uri.path) contains "/cgi-bin/") or (lower(http.request.uri.path) contains "/vendor/phpunit") or (lower(http.request.uri.path) contains "/actuator") or (lower(http.request.uri.path) contains "/server-status") or (lower(http.request.uri.path) contains "/.aws") or (lower(http.request.uri.path) contains "/.vscode") or (lower(http.request.uri.path) contains "/boaform") or (http.request.uri.path contains "..")
```

Cloudflare drops these requests itself. An address probing paths outside this
list is still banned by fail2ban.
