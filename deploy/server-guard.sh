#!/usr/bin/env bash
# Bans the IP addresses that probe the server for holes or guess passwords.
# Run as root on each server (safe to run again):
#   bash deploy/server-guard.sh                    # install / update (fail2ban + nginx ban list)
#   bash deploy/server-guard.sh status             # what is banned now, per rule
#   bash deploy/server-guard.sh test               # which addresses in today's logs the rules would catch (bans nothing)
#   bash deploy/server-guard.sh unban 1.2.3.4      # lift a ban everywhere
#   bash deploy/server-guard.sh allow 1.2.3.4      # never ban this address (adds it to the white list)
#   bash deploy/server-guard.sh cloudflare TOKEN ZONE_ID   # also ban at Cloudflare (optional, see docs/ip-guard.md)
#
# Rules (fail2ban):
#   kaptra-scan   one request for a typical hole: /.env, /.git/, wp-login, phpmyadmin,
#                 *.php, /cgi-bin/, ../ and the like (the site has none of these) -> 1 day
#   kaptra-admin  6 wrong admin keys in 10 min (tokens.D/admin, 401/429 from the review service) -> 1 day
#   kaptra-flood  300 requests cut by the nginx "api" limit in 1 min -> 15 min
#   kaptra-faucet 20 requests cut by the faucet limit in 10 min -> 1 hour
#   sshd          5 failed SSH logins in 10 min -> 1 day
#   recidive      banned 3 times in a day -> 1 week, every port
#   A repeat ban lasts twice as long as the one before (up to 4 weeks).
#
# How a web ban works. Visitors come through Cloudflare, so a firewall ban of
# their IP would do nothing (the connection comes from Cloudflare). nginx knows
# the real IP (CF-Connecting-IP, deploy/server-domain.sh), so a banned address
# gets "deny" in /etc/nginx/kaptra-bans.conf and receives 403 on every name of
# the site. The firewall also blocks it on 80/443 for requests that skip
# Cloudflare. With the "cloudflare" command the address is blocked at
# Cloudflare as well, and never reaches the server.
#
# Never banned: this server, connected and persistent peers (the other
# validators), Cloudflare, and every address in /etc/kaptra/guard-allow.txt
# (add your own with "allow").
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }

ALLOW_FILE=/etc/kaptra/guard-allow.txt
CF_ENV=/etc/kaptra/cloudflare-guard.env
BANS=/etc/nginx/kaptra-bans.conf
WEB_JAILS="kaptra-scan kaptra-admin kaptra-flood kaptra-faucet"
mkdir -p /etc/kaptra

have_nginx() { command -v nginx >/dev/null && [ -d /etc/nginx/conf.d ]; }
valid_ip() { [[ "$1" =~ ^[0-9A-Fa-f:.]+(/[0-9]{1,3})?$ ]]; }

jails() { fail2ban-client status 2>/dev/null | sed -n 's/.*Jail list:\s*//p' | tr -d ' ' | tr ',' ' '; }

allow_list() {
  local cf=""
  cf="$(curl -fsS --max-time 10 https://www.cloudflare.com/ips-v4 2>/dev/null; echo; curl -fsS --max-time 10 https://www.cloudflare.com/ips-v6 2>/dev/null)" || true
  [ -n "$(echo "$cf" | tr -d '[:space:]')" ] || cf="$(sed -n 's/^set_real_ip_from \(.*\);/\1/p' /etc/nginx/conf.d/cloudflare-realip.conf 2>/dev/null)"
  # peers this node is connected to now and its persistent peers: partner validators
  local peers=""
  peers="$(curl -fsS --max-time 5 127.0.0.1:26657/net_info 2>/dev/null | python3 -c 'import json,sys
try:
  for p in json.load(sys.stdin)["result"]["peers"]: print(p["remote_ip"])
except Exception: pass' 2>/dev/null)" || true
  local pp
  pp="$(grep -h '^persistent_peers' /var/lib/kaptra/*/config/config.toml /var/lib/kaptra/*/*/config/config.toml /root/.kaptra*/config/config.toml 2>/dev/null | grep -oE '@[0-9.]+:' | tr -d '@:')" || true
  {
    echo "127.0.0.1/8 ::1"
    hostname -I 2>/dev/null || true
    echo "$cf"; echo "$peers"; echo "$pp"
    { [ -f "$ALLOW_FILE" ] && grep -v "^\s*#" "$ALLOW_FILE" || true; }
  } | tr ' \t' '\n\n' | grep -E '^[0-9A-Fa-f:.]+(/[0-9]+)?$' | sort -u | tr '\n' ' '
}

write_helper() {
  cat > /usr/local/sbin/kaptra-ban <<'SH'
#!/usr/bin/env bash
# kaptra-ban start|add|del JAIL [IP] - called by fail2ban (action kaptra-web), see deploy/server-guard.sh
set -u
cmd="$1"; jail="$2"; ip="${3:-}"
BANS=/etc/nginx/kaptra-bans.conf
CF_ENV=/etc/kaptra/cloudflare-guard.env
[[ "$jail" =~ ^[a-z0-9-]+$ ]] || exit 1
[ -z "$ip" ] || [[ "$ip" =~ ^[0-9A-Fa-f:.]+(/[0-9]{1,3})?$ ]] || exit 1
exec 9>/run/kaptra-ban.lock; flock 9
touch "$BANS"
line="deny $ip; # f2b:$jail"
case "$cmd" in
  start) grep -v "# f2b:$jail\$" "$BANS" > "$BANS.tmp"; cat "$BANS.tmp" > "$BANS"; rm -f "$BANS.tmp" ;; # fail2ban re-adds the bans that are still on
  add)   grep -qxF "$line" "$BANS" || echo "$line" >> "$BANS" ;;
  del)   grep -vxF "$line" "$BANS" > "$BANS.tmp"; cat "$BANS.tmp" > "$BANS"; rm -f "$BANS.tmp" ;;
  *) exit 1 ;;
esac
if command -v nginx >/dev/null; then nginx -t -q 2>/dev/null && { systemctl reload nginx 2>/dev/null || nginx -s reload; }; fi

# Cloudflare IP Access Rules (optional): block at the edge too
[ -f "$CF_ENV" ] && [ -n "$ip" ] && [ "$cmd" != start ] || exit 0
. "$CF_ENV"
[ -n "${CF_API_TOKEN:-}" ] && [ -n "${CF_ZONE_ID:-}" ] || exit 0
API="https://api.cloudflare.com/client/v4/zones/$CF_ZONE_ID/firewall/access_rules/rules"
target=ip; [[ "$ip" == */* ]] && target=ip_range; [[ "$ip" == *:* && "$ip" != */* ]] && target=ip6
(
  if [ "$cmd" = add ]; then
    curl -sS --max-time 20 -X POST "$API" -H "Authorization: Bearer $CF_API_TOKEN" -H 'Content-Type: application/json' \
      --data "{\"mode\":\"block\",\"configuration\":{\"target\":\"$target\",\"value\":\"$ip\"},\"notes\":\"kaptra-guard $jail $(date -u +%F)\"}" \
      | grep -q '"success":true' && echo "$(date -u +%FT%TZ) cloudflare block $ip ($jail)" || echo "$(date -u +%FT%TZ) cloudflare block $ip FAILED (or already blocked)"
  elif ! grep -q "^deny $ip; " "$BANS"; then  # lifted from every rule: remove it at Cloudflare too
    for id in $(curl -fsS --max-time 20 -G "$API" -H "Authorization: Bearer $CF_API_TOKEN" --data-urlencode "configuration.value=$ip" --data-urlencode "per_page=50" \
                | python3 -c 'import json,sys
for r in json.load(sys.stdin).get("result") or []:
  if (r.get("notes") or "").startswith("kaptra-guard"): print(r["id"])'); do
      curl -fsS --max-time 20 -X DELETE "$API/$id" -H "Authorization: Bearer $CF_API_TOKEN" >/dev/null && echo "$(date -u +%FT%TZ) cloudflare unblock $ip"
    done
  fi
) >> /var/log/kaptra-guard-cloudflare.log 2>&1 &
exit 0
SH
  chmod 755 /usr/local/sbin/kaptra-ban
}

write_fail2ban() {
  cat > /etc/fail2ban/action.d/kaptra-web.conf <<'F2B'
# generated by deploy/server-guard.sh: ban in nginx (real IP behind Cloudflare) and, if set up, at Cloudflare
[Definition]
actionstart = /usr/local/sbin/kaptra-ban start <name>
actionstop =
actioncheck =
actionban = /usr/local/sbin/kaptra-ban add <name> <ip>
actionunban = /usr/local/sbin/kaptra-ban del <name> <ip>
F2B

  cat > /etc/fail2ban/filter.d/kaptra-scan.conf <<'F2B'
# generated by deploy/server-guard.sh: requests for files and admin panels the site does not have
[Definition]
failregex = ^<HOST> \S+ \S+ \[[^\]]*\] "[A-Z]+ (?:https?://[^/" ]+)?[^" ]*?(?i:/\.env|/\.git(?:/|config)|/\.svn/|/\.hg/|/\.aws/|/\.ssh/|/\.docker|/\.htaccess|/\.htpasswd|/\.ds_store|/\.vscode/|/\.idea/|wp-login|wp-admin|wp-content|wp-includes|wp-config|wp-json|xmlrpc|phpmyadmin|phpinfo|/pma/|/myadmin|/adminer|\.php|\.aspx?(?:[?/]|$)|\.jsp(?:[?/]|$)|\.cgi(?:[?/]|$)|/cgi-bin/|/vendor/phpunit|/actuator|/server-status|/boaform|/hnap1|/owa/|/autodiscover|/solr/|/manager/html|/etc/passwd|/proc/self|\.\./|%%2e%%2e|\.sql(?:\.gz)?(?:[?/]|$)|/\.well-known/[^" ]*\.php)[^" ]* HTTP/[0-9.]+"
ignoreregex = ^<HOST> \S+ \S+ \[[^\]]*\] "[A-Z]+ /\.well-known/acme-challenge/
F2B

  cat > /etc/fail2ban/filter.d/kaptra-admin.conf <<'F2B'
# generated by deploy/server-guard.sh: wrong admin key on tokens.D/admin (the review service answers 401, then 429)
[Definition]
failregex = ^<HOST> \S+ \S+ \[[^\]]*\] "[A-Z]+ /(?:api/review/)?admin[^" ]* HTTP/[0-9.]+" (?:401|429)
ignoreregex =
F2B

  cat > /etc/fail2ban/filter.d/kaptra-flood.conf <<'F2B'
# generated by deploy/server-guard.sh: requests cut by the nginx per-visitor limit (zone "api")
[Definition]
failregex = ^\s*\[(?:error|warn|notice|info)\] \d+#\d+: \*\d+ limiting requests, excess: [\d.]+ by zone "api", client: <HOST>,
ignoreregex =
datepattern = {^LN-BEG}
F2B

  cat > /etc/fail2ban/filter.d/kaptra-faucet.conf <<'F2B'
# generated by deploy/server-guard.sh: requests cut by the faucet limit (zone "faucet")
[Definition]
failregex = ^\s*\[(?:error|warn|notice|info)\] \d+#\d+: \*\d+ limiting requests, excess: [\d.]+ by zone "faucet", client: <HOST>,
ignoreregex =
datepattern = {^LN-BEG}
F2B

  local allow web=""
  allow="$(allow_list)"
  if have_nginx; then
    web="
[kaptra-scan]
enabled  = true
filter   = kaptra-scan
logpath  = /var/log/nginx/access.log
maxretry = 1
findtime = 10m
bantime  = 1d
action   = kaptra-web
           iptables-multiport[name=kaptra-scan, port=\"http,https\"]

[kaptra-admin]
enabled  = true
filter   = kaptra-admin
logpath  = /var/log/nginx/access.log
maxretry = 6
findtime = 10m
bantime  = 1d
action   = kaptra-web
           iptables-multiport[name=kaptra-admin, port=\"http,https\"]

[kaptra-flood]
enabled  = true
filter   = kaptra-flood
logpath  = /var/log/nginx/error.log
maxretry = 300
findtime = 1m
bantime  = 15m
action   = kaptra-web
           iptables-multiport[name=kaptra-flood, port=\"http,https\"]

[kaptra-faucet]
enabled  = true
filter   = kaptra-faucet
logpath  = /var/log/nginx/error.log
maxretry = 20
findtime = 10m
bantime  = 1h
action   = kaptra-web
           iptables-multiport[name=kaptra-faucet, port=\"http,https\"]
"
  fi
  local recidive_web=""
  have_nginx && recidive_web="
           kaptra-web"
  cat > /etc/fail2ban/jail.d/kaptra.local <<F2B
# generated by deploy/server-guard.sh (run it again to update; white list: $ALLOW_FILE)
[DEFAULT]
ignoreself = true
backend = auto
ignoreip = $allow
banaction = iptables-multiport
banaction_allports = iptables-allports
bantime.increment = true
bantime.factor = 2
bantime.maxtime = 4w
dbpurgeage = 30d

[sshd]
enabled  = true
backend  = systemd
mode     = aggressive
port     = ssh
maxretry = 5
findtime = 10m
bantime  = 1d
$web
[recidive]
enabled  = true
logpath  = /var/log/fail2ban.log
maxretry = 3
findtime = 1d
bantime  = 1w
action   = iptables-allports[name=recidive]$recidive_web
F2B
}

write_nginx() {
  have_nginx || return 0
  touch "$BANS"
  cat > /etc/nginx/conf.d/kaptra-guard.conf <<NGX
# generated by deploy/server-guard.sh: addresses banned by fail2ban get 403 on every site name
include $BANS;
NGX
  nginx -t -q || { echo "nginx config test failed: removing kaptra-guard.conf" >&2; rm -f /etc/nginx/conf.d/kaptra-guard.conf; return 1; }
  systemctl reload nginx
}

install() {
  echo "==> fail2ban"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq >/dev/null || true
  apt-get install -y -qq fail2ban python3-systemd >/dev/null
  [ -f "$ALLOW_FILE" ] || printf '# one address or network per line: never banned (deploy/server-guard.sh)\n' > "$ALLOW_FILE"
  touch /var/log/fail2ban.log
  have_nginx && touch /var/log/nginx/access.log /var/log/nginx/error.log
  write_helper
  write_nginx
  write_fail2ban
  systemctl enable -q fail2ban
  systemctl restart fail2ban
  sleep 3
  fail2ban-client ping >/dev/null || { journalctl -u fail2ban -n 30 --no-pager >&2; echo "fail2ban did not start" >&2; exit 1; }
  [ -n "$(jails)" ] || { journalctl -u fail2ban -n 30 --no-pager >&2 || true; echo "fail2ban started without rules: see the lines above" >&2; exit 1; }
  echo "==> rules on: $(jails)"
  echo "==> never banned: $(sed -n 's/^ignoreip = //p' /etc/fail2ban/jail.d/kaptra.local | wc -w) addresses/networks (this server, peers, Cloudflare, $ALLOW_FILE)"
  if command -v sshd >/dev/null; then
    pa="$(sshd -T 2>/dev/null | awk '$1=="passwordauthentication"{print $2}')"
    [ "$pa" = no ] && echo "==> SSH: passwords are off, keys only (good)" || echo "==> SSH: password login is ON. Keys only is safer: PasswordAuthentication no in /etc/ssh/sshd_config (check your key works first)"
  fi
  [ -f "$CF_ENV" ] && echo "==> Cloudflare: web bans are also sent to Cloudflare" || echo "==> Cloudflare: not connected (optional: bash deploy/server-guard.sh cloudflare TOKEN ZONE_ID)"
  echo "GUARD=ok"
}

status() {
  for j in $(jails); do
    fail2ban-client status "$j" | awk -v j="$j" '/Currently banned/{n=$NF} /Total banned/{t=$NF} /Banned IP list/{sub(/.*Banned IP list:\s*/,""); l=$0} END{printf "%-14s banned now %s (total %s)%s\n", j, n, t, (l!=""?": "l:"")}'
  done
  [ -f "$BANS" ] && echo "nginx ban list: $(grep -c '^deny' "$BANS" || true) lines in $BANS"
  [ -f /var/log/kaptra-guard-cloudflare.log ] && { echo "Cloudflare (last 5):"; tail -n 5 /var/log/kaptra-guard-cloudflare.log; }
  return 0
}

case "${1:-install}" in
  install) install ;;
  status) status ;;
  test)
    have_nginx || { echo "no nginx here: only SSH is guarded"; exit 0; }
    for f in kaptra-scan:/var/log/nginx/access.log kaptra-admin:/var/log/nginx/access.log kaptra-flood:/var/log/nginx/error.log kaptra-faucet:/var/log/nginx/error.log; do
      j="${f%%:*}"; l="${f#*:}"
      echo "== $j ($l): matches per address, top 15"
      fail2ban-regex -o ip "$l" "/etc/fail2ban/filter.d/$j.conf" 2>/dev/null | sort | uniq -c | sort -rn | head -15
    done
    ;;
  unban)
    ip="${2:?IP address}"; valid_ip "$ip" || { echo "not an IP address: $ip" >&2; exit 1; }
    fail2ban-client unban "$ip" >/dev/null || true
    for j in $WEB_JAILS recidive; do /usr/local/sbin/kaptra-ban del "$j" "$ip" 2>/dev/null || true; done
    echo "unbanned $ip"
    ;;
  allow)
    ip="${2:?IP address or network}"; valid_ip "$ip" || { echo "not an IP address: $ip" >&2; exit 1; }
    grep -qxF "$ip" "$ALLOW_FILE" 2>/dev/null || echo "$ip" >> "$ALLOW_FILE"
    fail2ban-client unban "$ip" >/dev/null 2>&1 || true
    for j in $WEB_JAILS recidive; do /usr/local/sbin/kaptra-ban del "$j" "$ip" 2>/dev/null || true; done
    write_fail2ban; fail2ban-client reload >/dev/null 2>&1
    echo "$ip will never be banned"
    ;;
  cloudflare)
    tok="${2:?Cloudflare API token (Zone > Firewall Services > Edit)}"; zone="${3:?Zone ID (Cloudflare > kaptra.xyz > Overview, right column)}"
    [[ "$zone" =~ ^[0-9a-f]{32}$ ]] || { echo "Zone ID should be 32 hex characters" >&2; exit 1; }
    r="$(curl -sS --max-time 20 -G "https://api.cloudflare.com/client/v4/zones/$zone/firewall/access_rules/rules" -H "Authorization: Bearer $tok" --data-urlencode per_page=1)"
    echo "$r" | grep -q '"success":true' || { echo "Cloudflare refused: $r" >&2; echo "The token needs: Zone > Firewall Services > Edit, for this zone" >&2; exit 1; }
    umask 077; printf 'CF_API_TOKEN=%q\nCF_ZONE_ID=%q\n' "$tok" "$zone" > "$CF_ENV"
    echo "Cloudflare connected: new web bans are also blocked at Cloudflare (log: /var/log/kaptra-guard-cloudflare.log)"
    ;;
  *) sed -n '2,10p' "$0"; exit 1 ;;
esac
