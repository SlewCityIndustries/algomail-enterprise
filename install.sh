#!/usr/bin/env bash
# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
#
# Installs or updates AlgoMail Enterprise on a server with Docker. Asks a few questions on the first run. Safe to run again.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SECRETS="$ROOT/secrets"
ENV_FILE="$ROOT/.env"
ASSUME_YES=0
declare -A GIVEN=()

say()  { printf '\n\033[1;34m==>\033[0m %s\n' "$*"; }
ok()   { printf '  \033[32mok\033[0m    %s\n' "$*"; }
bad()  { printf '  \033[31mfix\033[0m   %s\n' "$*"; PROBLEMS=$((PROBLEMS + 1)); }
die()  { printf 'Error: %s\n' "$*" >&2; exit 1; }
PROBLEMS=0

usage() {
  cat <<'USAGE'
Usage: sudo ./install.sh [command] [options]

  install                Set up (asks a few questions the first time), or apply changes and update. The default.
  configure              Answer the setup questions again, then install.
  create-admin <email>   Create an administrator, or print a new password link for one (also removes the second factor).
  add-domain <domain> --backend host[,host] [--port 25] [--tls verify|require|opportunistic]
             [--algorand ADDRESS] [--usdc 0.05] [--algo 0.3]
                         Protect a domain, in monitor mode. The portal does the same.
  setup <domain>         Print what to change at the backend and in DNS for a domain.
  dns                    Print the DNS records of the gateway itself.
  check                  Test containers, certificates, ports, DNS and the way out.
  certs                  Ask Let's Encrypt now for certificates still missing (after fixing DNS). Bundled proxy only.
  status                 Show the containers.
  logs [service]         Follow the logs: gateway, worker, api, postfix, web, proxy, certbot, db or certsync.

Options for install and configure, to answer the questions ahead of time (for scripts):
  --gateway-host NAME      Name of the mail gateway, the target of your MX records, such as gateway.example.com
  --portal-host NAME       Name of the portal and payment pages, such as mail.example.com
  --name "My Mail"         Name shown to people who write to you.
  --email you@example.com  Contact address for Let's Encrypt.
  --own-proxy              Do not start the bundled nginx and certbot; you run your own reverse proxy.
  --external-db            Do not start the bundled PostgreSQL; set DB_HOST and the rest in .env (docs/HA.md).
  --yes                    Take the defaults for every question that was not answered by an option.
USAGE
}

compose() { docker compose --project-directory "$ROOT" "$@"; }
# Reads one value from .env without running it as a script.
setting() { [[ -f "$ENV_FILE" ]] && sed -n "s/^$1=//p" "$ENV_FILE" | tail -1 | sed -E 's/^"(.*)"$/\1/' || true; }
# Writes one value into .env, replacing the line that has it or adding one.
set_setting() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp)"
  if grep -q "^$key=" "$ENV_FILE"; then
    awk -v k="$key" -v v="$value" 'BEGIN { FS = OFS = "=" } $1 == k && !done { print k "=" v; done = 1; next } { print }' "$ENV_FILE" >"$tmp"
  else
    cat "$ENV_FILE" >"$tmp"; printf '%s=%s\n' "$key" "$value" >>"$tmp"
  fi
  cat "$tmp" >"$ENV_FILE"; rm -f "$tmp"
}

HOST_RE='^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$'
EMAIL_RE='^[^@[:space:]]+@([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$'

# ask <variable> <question> <default> <pattern> <explanation of the pattern>
ask() {
  local var="$1" question="$2" default="$3" pattern="$4" rule="$5" answer
  if [[ -n "${GIVEN[$var]:-}" ]]; then answer="${GIVEN[$var]}"
  elif (( ASSUME_YES )) || [[ ! -r /dev/tty ]]; then answer="$default"
  else
    while :; do
      read -r -p "  $question${default:+ [$default]}: " answer </dev/tty || die "No answer."
      answer="${answer:-$default}"
      [[ "$answer" =~ $pattern ]] && break
      printf '    %s\n' "$rule"
    done
  fi
  [[ "$answer" =~ $pattern ]] || die "$question: \"$answer\" is not valid. $rule"
  printf -v "$var" '%s' "$answer"
}

# Adds or removes one profile in COMPOSE_PROFILES.
profile() {
  local list; list=",$(setting COMPOSE_PROFILES),"; list="${list//,$1,/,}"
  [[ "$2" == off ]] || list="$list$1,"
  list="${list#,}"; set_setting COMPOSE_PROFILES "${list%,}"
}

configure() {
  [[ -f "$ENV_FILE" ]] || install -m 0600 "$ROOT/.env.example" "$ENV_FILE"
  local current parent
  say "Setting up the gateway (Enter keeps the value in brackets)"
  current="$(setting GATEWAY_HOST)"; [[ "$current" != *.example.com ]] || current=""
  ask GATEWAY_HOST "Name of the mail gateway, where MX records will point" "$current" "$HOST_RE" "A host name in lowercase, such as gateway.example.com."
  [[ "$GATEWAY_HOST" == *.*.* ]] || die "Use a name below your domain, such as gateway.$GATEWAY_HOST: the gateway needs DNS records of its own."
  parent="${GATEWAY_HOST#*.}"
  current="$(setting PORTAL_HOST)"; [[ "$current" != *.example.com ]] || current=""
  ask PORTAL_HOST "Name of the portal and the payment pages" "${current:-mail.$parent}" "$HOST_RE" "A host name in lowercase."
  [[ "$GATEWAY_HOST" != "$PORTAL_HOST" ]] || die "The two names must differ."
  current="$(setting SITE_NAME)"
  ask SITE_NAME "Name shown to people who write to you" "${current:-AlgoMail Enterprise}" '^[^#"$\\`]{1,40}$' 'Up to 40 characters, without # " $ \ or `.'

  [[ -z "${GIVEN[EXTERNAL_DB]:-}" ]] || profile db off
  if [[ -n "${GIVEN[OWN_PROXY]:-}" ]]; then profile proxy off
  elif [[ -z "${GIVEN[GATEWAY_HOST]:-}" ]] && (( ! ASSUME_YES )) && [[ -r /dev/tty ]]; then
    local yn; ask yn "Start the bundled nginx on ports 80 and 443, with Let's Encrypt certificates? (no: you run your own proxy)" \
      "$([[ "$(setting COMPOSE_PROFILES)" == *proxy* ]] && echo yes || echo no)" '^(yes|no|y|n)$' "Answer yes or no."
    [[ "$yn" == y* ]] && profile proxy on || profile proxy off
  fi
  if [[ "$(setting COMPOSE_PROFILES)" == *proxy* ]]; then
    ask ACME_EMAIL "Your email address, for Let's Encrypt" "$(setting ACME_EMAIL)" "$EMAIL_RE" "An email address."
    set_setting ACME_EMAIL "$ACME_EMAIL"
  else
    cat <<TEXT

    Your own reverse proxy must forward https://$PORTAL_HOST to 127.0.0.1:$(setting LOCAL_HTTP_PORT).
    proxy/nginx-example.conf shows how. Postfix needs a certificate for $GATEWAY_HOST: set CERT_SOURCE,
    CERT_FILE and KEY_FILE in .env.
TEXT
  fi
  local key; for key in GATEWAY_HOST PORTAL_HOST SITE_NAME; do set_setting "$key" "${!key}"; done
  if [[ -z "$(setting PUBLIC_IP)" ]]; then
    current="$(public_ip)"; [[ "$current" == YOUR.SERVER.IP ]] || set_setting PUBLIC_IP "$current"
  fi
  ok "Saved in $ENV_FILE"
}

load_settings() {
  [[ -f "$ENV_FILE" ]] || die "There is no .env yet. Run: sudo $ROOT/install.sh"
  GATEWAY_HOST="$(setting GATEWAY_HOST)"; PORTAL_HOST="$(setting PORTAL_HOST)"
  SELECTOR="$(setting DKIM_SELECTOR)"; LOCAL_PORT="$(setting LOCAL_HTTP_PORT)"; METRICS_PORT="$(setting LOCAL_METRICS_PORT)"
  RELAYHOST="$(setting RELAYHOST)"; SITE_NAME="$(setting SITE_NAME)"; SITE_NAME="${SITE_NAME:-AlgoMail Enterprise}"
  USE_PROXY=0; [[ "$(setting COMPOSE_PROFILES)" != *proxy* ]] || USE_PROXY=1
  USE_DB=0; [[ ",$(setting COMPOSE_PROFILES)," != *,db,* ]] || USE_DB=1
  local name
  for name in GATEWAY_HOST PORTAL_HOST; do
    [[ "${!name}" =~ $HOST_RE && "${!name}" != *.example.com ]] || die "$name in .env is \"${!name}\". Run: sudo ./install.sh configure"
  done
  [[ "$SELECTOR" =~ ^[a-z0-9-]+$ ]] || die "DKIM_SELECTOR in .env may use a-z, 0-9 and dashes."
  (( USE_DB )) || [[ -n "$(setting DB_HOST)" ]] || die "Without the bundled database, set DB_HOST (and DB_PORT, DB_NAME, DB_USER, DB_SSL) in .env, and put the password into secrets/db_password."
  if (( USE_PROXY )); then
    [[ "$(setting ACME_EMAIL)" =~ $EMAIL_RE ]] || die "ACME_EMAIL in .env must be your email address. Run: sudo ./install.sh configure"
  elif [[ -z "$(setting CERT_FILE)" ]]; then
    printf '\033[33mNote:\033[0m without the bundled proxy, set CERT_SOURCE, CERT_FILE and KEY_FILE in .env, or port 25 keeps a self-signed certificate.\n'
  fi
}

check_server() {
  command -v docker >/dev/null && docker compose version >/dev/null 2>&1 || die "Docker with the Compose plugin is missing. See https://docs.docker.com/engine/install/"
  command -v openssl >/dev/null && command -v curl >/dev/null || die "This needs openssl and curl, for example: apt-get install openssl curl"
}

check_ports() {
  local port
  # On a later run our own containers hold the ports.
  if [[ -z "$(compose ps -q postfix 2>/dev/null)" ]]; then
    [[ -z "$(ss -ltnH "sport = :25")" ]] || die "Port 25 is in use by another mail server. Debian often runs exim4 or postfix: sudo systemctl disable --now exim4 postfix"
  fi
  if (( USE_PROXY )) && [[ -z "$(compose ps -q proxy 2>/dev/null)" ]]; then
    for port in 80 443; do
      [[ -z "$(ss -ltnH "sport = :$port")" ]] || die "Port $port is in use, probably by another web server. Stop it, or run \"sudo ./install.sh configure\" and answer no to the bundled proxy."
    done
  fi
  [[ "$LOCAL_PORT" =~ ^[0-9]+$ && "$METRICS_PORT" =~ ^[0-9]+$ ]] || die "LOCAL_HTTP_PORT and LOCAL_METRICS_PORT in .env must be port numbers."
  if [[ -z "$(compose ps -q --status running web 2>/dev/null)" ]]; then
    for port in "$LOCAL_PORT" "$METRICS_PORT"; do
      [[ -z "$(ss -ltnH "sport = :$port")" ]] || die "Port $port is in use by another program. Choose a free one in .env (LOCAL_HTTP_PORT, LOCAL_METRICS_PORT)."
    done
  fi
}

prepare_secrets() {
  # Only root can enter the folder. The files themselves are readable, because the containers run as other users.
  install -d -m 0700 "$SECRETS"
  local name
  for name in db_admin_password db_password app_secret; do
    if [[ "$name" == db_password ]] && (( ! USE_DB )) && [[ ! -s "$SECRETS/$name" ]]; then die "Put the password of your PostgreSQL user into $SECRETS/db_password first."; fi
    [[ -s "$SECRETS/$name" ]] || openssl rand -hex 32 >"$SECRETS/$name"
  done
  [[ -s "$SECRETS/dkim.pem" ]] || { say "Creating the DKIM key"; openssl genrsa -out "$SECRETS/dkim.pem" 2048 2>/dev/null; }
  # Empty: not used. relay_client.* is a certificate that the gateway shows to the backends (docs/MICROSOFT365.md).
  for name in relayhost_password relay_client.crt relay_client.key; do [[ -e "$SECRETS/$name" ]] || : >"$SECRETS/$name"; done
  chmod 0644 "$SECRETS"/*
  # certbot's certificates and keys, read by the proxy and certsync.
  install -d -m 0700 "$ROOT/data" "$ROOT/data/letsencrypt"
}

# Fingerprint of the files that containers read directly. A running container keeps seeing the old version of a
# replaced file, and Compose does not notice such a change.
mounted_files() { cat "$SECRETS"/* "$ROOT/certsync/certsync.sh" "$ROOT/postgres/roles.sh" "$ROOT/proxy/certbot.sh" | sha256sum; }

start_stack() {
  local -a recreate=()
  [[ "$(cat "$SECRETS/.applied" 2>/dev/null)" == "$(mounted_files)" ]] || recreate=(--force-recreate)
  say "Building and starting the containers (the first build takes a few minutes)"
  compose build --pull
  compose pull -q certsync
  (( ! USE_PROXY )) || compose pull -q certbot
  (( ! USE_DB )) || { compose up -d "${recreate[@]}" --wait db && compose exec -T db sh /docker-entrypoint-initdb.d/10-roles.sh </dev/null; } || die "The database does not start: sudo ./install.sh logs db"
  compose up -d "${recreate[@]}" --remove-orphans --wait --wait-timeout 300 || { compose ps -a; compose logs --tail 30 >&2; die "Not every container became healthy; see above."; }
  mounted_files >"$SECRETS/.applied"
  if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
    local port ports=(25); (( ! USE_PROXY )) || ports+=(80 443)
    for port in "${ports[@]}"; do ufw allow "$port/tcp" >/dev/null; done
    ok "Opened ports ${ports[*]} in ufw"
  fi
}

public_ip() {
  local ip; ip="$(setting PUBLIC_IP)"
  [[ -n "$ip" ]] || ip="$(curl -4fsS --max-time 8 https://1.1.1.1/cdn-cgi/trace 2>/dev/null | sed -n 's/^ip=//p' || true)"
  [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || ip=YOUR.SERVER.IP
  printf '%s' "$ip"
}
dkim_public() { openssl rsa -in "$SECRETS/dkim.pem" -pubout -outform DER 2>/dev/null | base64 -w0; }

print_dns() {
  local ip row='  %-5s %-34s %-40s %s\n'; ip="$(public_ip)"
  printf '\nDNS records of the gateway itself (create them at your DNS provider)\n\n'
  # shellcheck disable=SC2059
  {
    printf "$row" Type Name Content Note
    printf "$row" A "$GATEWAY_HOST" "$ip" "never through a web proxy (Cloudflare: DNS only)"
    printf "$row" A "$PORTAL_HOST" "$ip" ""
    printf "$row" MX "$GATEWAY_HOST" "$GATEWAY_HOST" "priority 10; brings bounces of notices back"
    printf "$row" TXT "$GATEWAY_HOST" "v=spf1 a -all" ""
    printf "$row" TXT "_dmarc.$GATEWAY_HOST" "v=DMARC1; p=reject" ""
    printf "$row" TXT "$SELECTOR._domainkey.$GATEWAY_HOST" "(the next line, all of it)" ""
  }
  printf '\nv=DKIM1; k=rsa; p=%s\n' "$(dkim_public)"
  cat <<TEXT

  Reverse DNS (set by the server's provider):  $ip  ->  $GATEWAY_HOST

These names are the gateway's own. The SPF, DKIM and DMARC records of your company's domains stay as they are.
Do not change any domain's MX record yet: first add the domain in the portal, test its backend, and follow its setup steps.
TEXT
}

# Asks a public resolver, so that local caches and hosts files do not hide a mistake.
lookup() {
  curl -fsS --max-time 8 -H 'accept: application/dns-json' "https://cloudflare-dns.com/dns-query?name=$1&type=$2" 2>/dev/null |
    sed -n 's/.*"Answer":\[\([^]]*\)\].*/\1/p' | grep -o '"data":"\([^"\\]\|\\.\)*"' | sed -E 's/^"data":"(.*)"$/\1/; s/\\"( \\")?//g; s/\.$//' || true
}

check_all() {
  local ip out; ip="$(public_ip)"
  say "Containers"
  local service state services=(api gateway worker postfix web certsync)
  (( ! USE_DB )) || services+=(db)
  (( ! USE_PROXY )) || services+=(proxy certbot)
  for service in "${services[@]}"; do
    state="$(compose ps --format '{{.State}} {{.Health}}' "$service" 2>/dev/null | sort -u)"
    case "$state" in "running healthy"|"running ") ok "$service" ;; *) bad "$service is ${state:-not running}: sudo ./install.sh logs $service" ;; esac
  done
  say "On this server"
  curl -fsS --max-time 10 -o /dev/null "http://127.0.0.1:$LOCAL_PORT/api/health" && ok "The portal and API answer" || bad "The portal does not answer on port $LOCAL_PORT"
  # Through the bundled proxy on this server, or through your own proxy by its public address.
  local -a via=(); (( ! USE_PROXY )) || via=(--resolve "$PORTAL_HOST:443:127.0.0.1")
  curl -fsS --max-time 10 -o /dev/null "${via[@]}" "https://$PORTAL_HOST/api/health" 2>/dev/null &&
    ok "https://$PORTAL_HOST works with a trusted certificate" || bad "https://$PORTAL_HOST does not work yet (DNS, or the certificate: sudo ./install.sh logs certbot; after fixing DNS: sudo ./install.sh certs)"
  out="$(echo QUIT | timeout 15 openssl s_client -connect 127.0.0.1:25 -starttls smtp -servername "$GATEWAY_HOST" -verify_hostname "$GATEWAY_HOST" 2>/dev/null || true)"
  grep -q 'Verify return code: 0' <<<"$out" && ok "Port 25 offers TLS with a trusted certificate for $GATEWAY_HOST" || bad "Port 25 has no trusted certificate for $GATEWAY_HOST yet: sudo ./install.sh logs certsync"
  # Other people's domains must be refused, always.
  out="$(smtp_try nobody@relay-test.invalid)"
  [[ "$out" == 5* ]] && ok "Mail for other domains is refused (no open relay)" || bad "Unexpected answer to a relay attempt: ${out:-none}"
  if [[ -n "$RELAYHOST" ]]; then ok "Notices go out through $RELAYHOST"
  elif compose exec -T postfix timeout 10 nc gmail-smtp-in.l.google.com 25 </dev/null 2>/dev/null | head -1 | grep -q '^220'; then ok "Outgoing port 25 is open"
  else bad "Outgoing port 25 is blocked. Ask the provider to open it (backends need it too), or set RELAYHOST in .env for the notices"; fi
  say "DNS, as seen from outside"
  [[ "$ip" != YOUR.SERVER.IP ]] || bad "Could not detect this server's public address. Set PUBLIC_IP in .env"
  [[ "$(lookup "$GATEWAY_HOST" A)" == "$ip" ]] && ok "$GATEWAY_HOST points to $ip" || bad "$GATEWAY_HOST must have the A record $ip, not through a web proxy. It has: $(lookup "$GATEWAY_HOST" A | xargs)"
  [[ -n "$(lookup "$PORTAL_HOST" A)" ]] && ok "$PORTAL_HOST has an address" || bad "$PORTAL_HOST has no A record"
  [[ "$(lookup "$GATEWAY_HOST" MX | awk '{print $2}' | sed 's/\.$//')" == "$GATEWAY_HOST" ]] && ok "MX of $GATEWAY_HOST is itself" || bad "$GATEWAY_HOST has no MX record for itself, so some bounces of notices get lost"
  [[ "$(lookup "$GATEWAY_HOST" TXT | grep '^v=spf1' || true)" == v=spf1* ]] && ok "SPF of $GATEWAY_HOST exists" || bad "The TXT record $GATEWAY_HOST (v=spf1 a -all) is missing"
  [[ "$(lookup "$SELECTOR._domainkey.$GATEWAY_HOST" TXT | tr -d ' ')" == *"p=$(dkim_public)"* ]] && ok "DKIM key matches" || bad "The TXT record $SELECTOR._domainkey.$GATEWAY_HOST is missing or has another key"
  [[ "$(lookup "_dmarc.$GATEWAY_HOST" TXT)" == v=DMARC1* ]] && ok "DMARC record exists" || bad "The TXT record _dmarc.$GATEWAY_HOST is missing"
  out="$(lookup "$(awk -F. '{print $4"."$3"."$2"."$1}' <<<"$ip").in-addr.arpa" PTR)"
  [[ "$out" == "$GATEWAY_HOST" ]] && ok "Reverse DNS of $ip is $GATEWAY_HOST" || bad "Reverse DNS of $ip should be $GATEWAY_HOST. It is: ${out:-missing}. Many servers refuse your notices without it"
  say "Protected domains"
  local name n=0
  while read -r name; do
    [[ -n "$name" ]] || continue; n=$((n + 1))
    out="$(lookup "$name" MX | awk '{print $2}' | sed 's/\.$//' | sort -u | xargs)"
    if [[ "$out" == "$GATEWAY_HOST" ]]; then ok "MX of $name is only this gateway"
    elif [[ " $out " == *" $GATEWAY_HOST "* ]]; then bad "$name has other MX records beside this gateway ($out). Spammers use those"
    else bad "MX of $name is not this gateway yet: ${out:-missing}. Change it last (sudo ./install.sh setup $name)"; fi
  done < <(compose exec -T api node dist/cli.js domains </dev/null 2>/dev/null || true)
  (( n )) || bad "No domain is protected yet. Add one in the portal, or with: sudo ./install.sh add-domain"
  echo
  if (( PROBLEMS )); then echo "$PROBLEMS to look at. \"sudo ./install.sh dns\" prints the gateway's records."; return 1; fi
  echo "Everything is in order."
}
# The answer of our own port 25 to one recipient.
smtp_try() {
  timeout 20 bash -c 'exec 3<>/dev/tcp/127.0.0.1/25; reply() { while read -r -t 15 l <&3; do [[ "$l" =~ ^[0-9]{3}- ]] || break; done; printf "%s" "$l"; }
    reply >/dev/null; for c in "EHLO check.$1" "MAIL FROM:<>" "RCPT TO:<$0>"; do printf "%s\r\n" "$c" >&3; a="$(reply)"; done; printf "QUIT\r\n" >&3; printf "%s" "$a"' "$1" "$GATEWAY_HOST" 2>/dev/null || true
}

finish() {
  say "$SITE_NAME is running"
  print_dns
  cat <<TEXT

Next:
  1. sudo ./install.sh create-admin you@example.com
  2. Create the DNS records above.$( (( USE_PROXY )) && printf ' The certificates arrive by themselves a few minutes later,\n     or at once after "sudo ./install.sh certs".')
  3. sudo ./install.sh check
  4. Sign in at https://$PORTAL_HOST/admin, add your domain and test its backend.
  5. Follow the steps shown there. The domain's MX record comes last, and enforcing after some days of monitoring.
TEXT
}

parse_install_options() {
  while (($#)); do case "$1" in
    --gateway-host|--portal-host|--name|--email)
      (($# >= 2)) || { usage >&2; exit 2; }
      case "$1" in
        --gateway-host) GIVEN[GATEWAY_HOST]="$2" ;; --portal-host) GIVEN[PORTAL_HOST]="$2" ;;
        --name) GIVEN[SITE_NAME]="$2" ;; --email) GIVEN[ACME_EMAIL]="$2" ;;
      esac; shift 2 ;;
    --own-proxy) GIVEN[OWN_PROXY]=1; shift ;;
    --external-db) GIVEN[EXTERNAL_DB]=1; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    *) usage >&2; exit 2 ;;
  esac; done
}

main() {
  local command=install
  case "${1:-}" in
    install|configure|dns|check|certs|status|logs|create-admin|add-domain|setup) command="$1"; shift ;;
    -h|--help|help) usage; return ;;
  esac
  [[ $EUID -eq 0 ]] || die "Run this with sudo: sudo $ROOT/install.sh $command"
  case "$command" in
    install|configure)
      parse_install_options "$@"
      check_server
      # Ask on the first run, on "configure", or when options were given.
      if [[ "$command" == configure || ! -f "$ENV_FILE" || ${#GIVEN[@]} -gt 0 ]] || [[ "$(setting GATEWAY_HOST)" == *.example.com ]]; then configure; fi
      load_settings; prepare_secrets; check_ports; start_stack; finish ;;
    dns) load_settings; print_dns ;;
    check) load_settings; check_all ;;
    certs) load_settings; (( USE_PROXY )) || die "The bundled proxy is off; your own tool gets the certificates."
      compose restart certbot
      # certbot's answers for both names, for up to two minutes.
      timeout 120 docker compose --project-directory "$ROOT" logs -f --since 5s certbot || true ;;
    status) compose ps -a ;;
    logs) compose logs -f --tail 100 "$@" ;;
    create-admin|add-domain|setup) load_settings; compose exec -T api node dist/cli.js "$command" "$@" ;;
  esac
}
main "$@"
