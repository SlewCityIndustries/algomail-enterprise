#!/usr/bin/env bash
# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
# For cron or a monitoring agent: exit code 0 = fine, 2 = something needs attention. Prints one line.
# Usage: scripts/monitor-check.sh [metrics URL] [longest wait in seconds]
set -euo pipefail
URL="${1:-http://127.0.0.1:9109/metrics}"; MAX="${2:-900}"
metrics="$(curl -fsS --max-time 10 "$URL")" || { echo "CRITICAL: no metrics from $URL"; exit 2; }
awk -v max="$MAX" '
  /^algomail_outbox_oldest_seconds\{kind="relay"\}/ && $2 > max { p = p " accepted mail waits for " $2 " s;" }
  /^algomail_heartbeat_age_seconds\{name="job:heartbeat"\}/ { seen = 1; if ($2 > 600) p = p " the worker is silent for " $2 " s;" }
  END { if (!seen) p = p " the worker has not reported for a day;"; if (p) { print "CRITICAL:" p; exit 2 } print "OK" }' <<<"$metrics"
