#!/usr/bin/env bash
# DumpDb.sh — mongodump whole databases into this repo, one folder per database
# (./<DbName>/), which is where mongodb-seed restores from.
#
# Usage:
#   bash DumpDb.sh                  # dumps BlocksRootDb and BlocksConfiguration
#   bash DumpDb.sh BlocksRootDb     # dumps only the listed database(s)
#
# Connection is read from .env.dump (CWD first, else beside this script):
#   DUMP_MONGO_URI   source URI, e.g. mongodb://user:pass@host:27017/?authSource=admin

set -euo pipefail

_script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

if [[ -f ".env.dump" ]]; then
  _env_file="$(pwd)/.env.dump"
else
  _env_file="$_script_dir/.env.dump"
fi
[[ -f "$_env_file" ]] || { echo "DumpDb.sh: no .env.dump in CWD or at $_script_dir/.env.dump" >&2; exit 1; }

set -a
# shellcheck disable=SC1090
source "$_env_file"
set +a

: "${DUMP_MONGO_URI:?set DUMP_MONGO_URI in $_env_file}"

# mongodump rejects a database in the URI path when --db is also given, so move
# it out: mongodb://u:p@h:27017/admin -> mongodb://u:p@h:27017/?authSource=admin
_scheme="${DUMP_MONGO_URI%%://*}://"
_rest="${DUMP_MONGO_URI#*://}"
if [[ "$_rest" == */* ]]; then
  _hosts="${_rest%%/*}"
  _path="${_rest#*/}"
  _uri_db="${_path%%\?*}"
  _query=""
  [[ "$_path" == *\?* ]] && _query="${_path#*\?}"
  if [[ -n "$_uri_db" && "$_query" != *authSource=* ]]; then
    _query="${_query:+$_query&}authSource=$_uri_db"
  fi
  DUMP_MONGO_URI="${_scheme}${_hosts}/${_query:+?$_query}"
fi

databases=("$@")
[[ ${#databases[@]} -gt 0 ]] || databases=(BlocksRootDb BlocksConfiguration)

_tmp_out="$_script_dir/.dump-tmp"
trap 'rm -rf -- "$_tmp_out"' EXIT

for db in "${databases[@]}"; do
  echo "=== Dumping database '$db' -> $_script_dir/$db ==="
  # Dump to a temp folder and swap it in only on success, so a failed dump keeps
  # the previous one and dropped collections don't linger in a fresh dump.
  rm -rf -- "$_tmp_out"
  mongodump \
    --uri "$DUMP_MONGO_URI" \
    --db "$db" \
    --out "$_tmp_out" \
    --verbose
  rm -rf -- "${_script_dir:?}/$db"
  mv -- "$_tmp_out/$db" "$_script_dir/$db"
done

echo "Done."
