#!/bin/sh
# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
# Writes main.cf from the environment, then runs Postfix in the foreground.
set -eu
: "${GATEWAY_HOST:?}" "${MAIL_SUBNET:?}"
GATEWAY_ADDR="${GATEWAY_ADDR:-gateway}"

tls=/etc/postfix/tls
mkdir -p "$tls"
install_cert() {
  if [ -s /certs/fullchain.pem ] && [ -s /certs/privkey.pem ]; then
    install -m 0600 /certs/privkey.pem "$tls/key.pem"
    install -m 0644 /certs/fullchain.pem "$tls/cert.pem"
  elif [ ! -s "$tls/cert.pem" ]; then
    echo "No certificate yet; using a self-signed one until it arrives"
    openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=$GATEWAY_HOST" -keyout "$tls/key.pem" -out "$tls/cert.pem" 2>/dev/null
    chmod 600 "$tls/key.pem"
  fi
}
install_cert

# Other mail servers get TLS when they offer it. A relay host gets our password, so there it is a must.
outgoing_tls=may
[ -z "${RELAYHOST:-}" ] || outgoing_tls=encrypt

dnsbl=""
for site in ${DNSBL_SITES:-}; do dnsbl="$dnsbl reject_rbl_client $site,"; done

cat >/etc/postfix/main.cf <<CONF
compatibility_level = 3.11
maillog_file = /dev/stdout
myhostname = $GATEWAY_HOST
mydomain = $GATEWAY_HOST
myorigin = \$myhostname
smtpd_banner = \$myhostname ESMTP
biff = no
inet_interfaces = all
inet_protocols = ipv4

# No local users, and no relaying. Every message from outside goes through the gateway process, which only ever
# stores mail for protected domains; Postfix itself delivers nothing but the gateway's own notices.
mydestination =
local_recipient_maps =
local_transport = error:local delivery is disabled
alias_maps =
alias_database =
# Deliberately only loopback: no network is trusted on port 25. Docker may show outside clients under the
# bridge's address, so trusting Docker networks here would be a mistake.
mynetworks = 127.0.0.0/8
notice_sources = $MAIL_SUBNET
# Bounces of notices come back to our own name and go to the gateway process.
relay_domains = \$myhostname
relay_recipient_maps =
relay_transport = gatewayin:[$GATEWAY_ADDR]:2525
transport_maps =

# The gateway process answers for each recipient: protected domain, existing mailbox, rate limit. The protected
# domains are in its database, so nothing here changes when you add one. If it is down, senders are told to retry.
smtpd_relay_restrictions = check_policy_service inet:$GATEWAY_ADDR:10040, reject
# Its answer is OK, a refusal, or the name of this class. Domains in monitor mode get OK: these checks would refuse mail
# before the gateway could deliver it and write down who sent it.
smtpd_restriction_classes = strict_checks
strict_checks =${dnsbl:+$dnsbl} reject_invalid_helo_hostname, reject_non_fqdn_helo_hostname, reject_non_fqdn_sender, reject_unknown_sender_domain, permit
smtpd_policy_service_default_action = 451 4.3.0 Temporary failure, try again later
smtpd_policy_service_timeout = 60s
smtpd_recipient_restrictions = permit
smtpd_helo_required = yes
smtpd_delay_reject = yes
smtpd_data_restrictions = reject_unauth_pipelining, permit
disable_vrfy_command = yes
strict_rfc821_envelopes = yes
smtputf8_enable = no
smtpd_forbid_bare_newline = normalize
smtpd_forbid_unauth_pipelining = yes

# The before-queue filter (used on port 25 in master.cf). Postfix takes the whole message, hands it to the gateway
# process, and gives the sending server that process's answer.
gateway_filter = inet:$GATEWAY_ADDR:2525
smtpd_proxy_timeout = 120s

# Limits per client address. Big senders use many connections at once.
smtpd_client_connection_count_limit = 20
smtpd_client_connection_rate_limit = 300
smtpd_client_message_rate_limit = 600
smtpd_error_sleep_time = 2s
smtpd_soft_error_limit = 5
smtpd_hard_error_limit = 10
smtpd_recipient_limit = 100
smtpd_timeout = 60s
message_size_limit = ${MAX_MESSAGE_BYTES:-37748736}
mailbox_size_limit = 0

# TLS. "may" in both directions: refusing plain SMTP on port 25 would lose mail.
smtpd_tls_security_level = may
smtpd_tls_chain_files = $tls/key.pem, $tls/cert.pem
smtpd_tls_protocols = >=TLSv1.2
smtpd_tls_loglevel = 1
smtp_tls_security_level = $outgoing_tls
smtp_tls_protocols = >=TLSv1.2
smtp_tls_CAfile = /etc/ssl/certs/ca-certificates.crt
smtp_tls_loglevel = 1
smtp_tls_session_cache_database = lmdb:\$data_directory/smtp_scache
smtpd_tls_session_cache_database = lmdb:\$data_directory/smtpd_scache
default_database_type = lmdb

enable_long_queue_ids = yes
# Only notices are ever queued here. A challenge that cannot be delivered for two days is not worth more.
maximal_queue_lifetime = 2d
bounce_queue_lifetime = 1d
notify_classes =
CONF

if [ -n "${RELAYHOST:-}" ]; then
  umask 077
  echo "$RELAYHOST ${RELAYHOST_USER:-}:$(cat /run/secrets/relayhost_password)" >/etc/postfix/sasl_passwd
  umask 022
  postmap lmdb:/etc/postfix/sasl_passwd
  cat >>/etc/postfix/main.cf <<CONF
relayhost = $RELAYHOST
smtp_sasl_auth_enable = yes
smtp_sasl_password_maps = lmdb:/etc/postfix/sasl_passwd
smtp_sasl_security_options = noanonymous
smtp_sasl_mechanism_filter = plain, login
CONF
fi

# The queue lives in a volume; set its owners again in case a new image has other user ids.
postfix set-permissions >/dev/null 2>&1 || true
postfix check

# Take over renewed certificates without a restart.
(
  while sleep 300; do
    if [ -s /certs/fullchain.pem ] && ! cmp -s /certs/fullchain.pem "$tls/cert.pem"; then
      install_cert && postfix reload
    fi
  done
) &
exec postfix start-fg
