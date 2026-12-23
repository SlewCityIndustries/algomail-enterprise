#!/bin/sh
# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
# Creates the database and its owner, who is no superuser. Runs when the database volume is new, and again from
# install.sh and restore.sh: an existing role only gets the password in secrets/.
set -eu
psql -v ON_ERROR_STOP=1 -q -U postgres -v app="$(cat /run/secrets/db_password)" <<'SQL'
SELECT 'CREATE ROLE algomail LOGIN' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'algomail') \gexec
ALTER ROLE algomail PASSWORD :'app';
SELECT 'CREATE DATABASE algomail OWNER algomail' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'algomail') \gexec
REVOKE CONNECT ON DATABASE algomail FROM PUBLIC;
SQL
