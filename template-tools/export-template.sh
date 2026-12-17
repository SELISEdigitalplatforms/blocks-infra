#!/usr/bin/env bash
# export-template.sh — build the client template seed (BlocksRootDb + BlocksConfiguration) from
# the LATEST state of a Blocks environment's database.
#
#   bash template-tools/export-template.sh [--env <file with DUMP_MONGO_URI>] [--out <dir>]
#
# Defaults: --env ./.env.dump, --out ./template   (the source = a Blocks environment kept up to date,
# e.g. dev; DUMP_MONGO_URI or BlocksSecret__DatabaseConnectionString in the env file)
#
# What it does
#   1. plan      read-only on the source: every collection + its rule (template-rules.js)
#   2. dump      mongodump per collection from the source, filtered at the source
#   3. scratch   restore into a throw-away local mongod (never writes to the source)
#   4. sanitize  blank the source environment's credentials (sanitize-template.js)
#   5. dump      the scratch copy becomes <out>/BlocksRootDb and <out>/BlocksConfiguration
#   6. report    <out>/MANIFEST.json + <out>/EXPORT-REPORT.txt (counts, unclassified collections)
#
# The connection string is read from the env file and passed to the tools through a temporary
# config file (mongodump/mongorestore --config) or the environment — never on a command line.
# Needs: mongosh, mongodump, mongorestore, and either mongod (local) or Docker.
set -euo pipefail
export MSYS_NO_PATHCONV=1

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
TOOL="$(cd "$HERE/.." && pwd)"
ENV_FILE="$TOOL/.env.dump"
OUT="$TOOL/template"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --env) ENV_FILE="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[[ -f "$ENV_FILE" ]] || { echo "env file not found: $ENV_FILE" >&2; exit 1; }
SOURCE_URI="$(grep -E '^(DUMP_MONGO_URI|BlocksSecret__DatabaseConnectionString)=' "$ENV_FILE" | head -1 | cut -d= -f2- | tr -d '\r' | sed -e 's/^ *//' -e 's/ *$//' -e 's/^"\(.*\)"$/\1/')"
[[ -n "$SOURCE_URI" ]] || { echo "DUMP_MONGO_URI is empty in $ENV_FILE" >&2; exit 1; }
SOURCE_HOST="$(sed -E 's#^mongodb(\+srv)?://([^@]*@)?([^/?]+).*#\3#' <<<"$SOURCE_URI")"

for t in mongosh mongodump mongorestore; do command -v "$t" >/dev/null || { echo "$t not found on PATH" >&2; exit 1; }; done
winpath() { cygpath -m "$1" 2>/dev/null || echo "$1"; }

WORK="$(mktemp -d)"; chmod 700 "$WORK"
SCRATCH_PORT="${SCRATCH_PORT:-27099}"
SCRATCH_URI="mongodb://127.0.0.1:${SCRATCH_PORT}/"
MONGOD_PID=""; SCRATCH_CONTAINER=""
cleanup() {
  [[ -n "$MONGOD_PID" ]] && { mongosh --quiet "$SCRATCH_URI" --eval 'db.getSiblingDB("admin").shutdownServer()' >/dev/null 2>&1 || kill "$MONGOD_PID" 2>/dev/null || true; }
  [[ -n "$SCRATCH_CONTAINER" ]] && docker rm -f "$SCRATCH_CONTAINER" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

# Source URI goes to the tools in a YAML config file inside the private work dir.
printf 'uri: "%s"\n' "$SOURCE_URI" > "$WORK/source.yaml"; chmod 600 "$WORK/source.yaml"

echo "== 1/6 plan (source host: $SOURCE_HOST, read-only)"
RULES_FILE="$(winpath "$HERE/template-rules.js")" TEMPLATE_DBS="BlocksRootDb,BlocksConfiguration" \
  mongosh "$SOURCE_URI" --quiet --file "$(winpath "$HERE/plan.js")" > "$WORK/plan.tsv"
awk -F'\t' '{m[$1" "$3]++} END {for (k in m) printf "   %-28s %d collections\n", k, m[k]}' "$WORK/plan.tsv" | sort

echo "== 2/6 dump from source (filtered at the source)"
mkdir -p "$WORK/raw"
while IFS=$'\t' read -r dbn coll mode q total kept cls; do
  [[ "$mode" == skip ]] && continue
  case "$mode" in
    all)   query='' ;;
    empty) query='{"_id":"__blocks_template_no_document__"}' ;;   # uses the _id index; dumps metadata + indexes only
    query) query="$q" ;;
  esac
  args=(--config "$(winpath "$WORK/source.yaml")" --quiet --db "$dbn" --collection "$coll" --out "$(winpath "$WORK/raw")")
  if [[ -n "$query" ]]; then
    printf '%s' "$query" > "$WORK/q.json"
    args+=(--queryFile "$(winpath "$WORK/q.json")")
  fi
  mongodump "${args[@]}" || { echo "   dump failed: $dbn.$coll" >&2; exit 1; }
  printf '   %-14s %-45s %-6s %8s -> %s\n' "$dbn" "$coll" "$mode" "$total" "$kept"
done < "$WORK/plan.tsv"

echo "== 3/6 scratch database"
if command -v mongod >/dev/null 2>&1; then
  mkdir -p "$WORK/scratch-db"
  mongod --dbpath "$(winpath "$WORK/scratch-db")" --port "$SCRATCH_PORT" --bind_ip 127.0.0.1 --quiet \
         --logpath "$(winpath "$WORK/mongod.log")" >/dev/null 2>&1 &
  MONGOD_PID=$!
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  SCRATCH_CONTAINER="blocks-template-scratch-$$"
  docker run -d --rm --name "$SCRATCH_CONTAINER" -p "127.0.0.1:${SCRATCH_PORT}:27017" mongo:8 >/dev/null
else
  echo "Need a local mongod or a running Docker for the scratch database." >&2; exit 1
fi
for i in $(seq 1 60); do mongosh --quiet "$SCRATCH_URI" --eval 'db.runCommand({ping:1}).ok' >/dev/null 2>&1 && break; sleep 1; done
mongorestore --quiet --uri "$SCRATCH_URI" --drop --nsInclude 'BlocksRootDb.*' --nsInclude 'BlocksConfiguration.*' "$(winpath "$WORK/raw")"

echo "== 4/6 sanitize (scratch copy only)"
mongosh "$SCRATCH_URI" --quiet --file "$(winpath "$HERE/sanitize-template.js")" | tee "$WORK/sanitize.txt"

echo "== 5/6 write template to $OUT"
mkdir -p "$WORK/final"
for dbn in BlocksRootDb BlocksConfiguration; do
  mongodump --quiet --uri "$SCRATCH_URI" --db "$dbn" --out "$(winpath "$WORK/final")"
done
[[ -n "$(ls "$WORK/final/BlocksRootDb/"*.bson 2>/dev/null)" ]] || { echo "final dump is empty — template left unchanged" >&2; exit 1; }
mkdir -p "$OUT"
for dbn in BlocksRootDb BlocksConfiguration; do
  rm -rf "$OUT/$dbn.prev"; [[ -d "$OUT/$dbn" ]] && mv "$OUT/$dbn" "$OUT/$dbn.prev"
  mv "$WORK/final/$dbn" "$OUT/"
done

echo "== 6/6 report"
STAMP="$(date -u +%FT%TZ)"
{
  echo "Blocks template seed — exported $STAMP from $SOURCE_HOST"
  echo
  printf '%-20s %-48s %-6s %10s %10s %s\n' DB COLLECTION RULE SOURCE KEPT NOTE
  while IFS=$'\t' read -r dbn coll mode q total kept cls; do
    note=""; [[ "$cls" == 0 ]] && note="UNCLASSIFIED (default rule) — classify in template-rules.js"
    printf '%-20s %-48s %-6s %10s %10s %s\n' "$dbn" "$coll" "$mode" "$total" "$kept" "$note"
  done < "$WORK/plan.tsv"
  echo; cat "$WORK/sanitize.txt"
} > "$OUT/EXPORT-REPORT.txt"
node -e '
  const fs=require("fs"); const rows=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map(l=>l.split("\t"));
  const m={exportedAtUtc:process.argv[2],sourceHost:process.argv[3],rootTenantId:"f080a1bea04280a72149fd689d50a48c",
    databases:{}};
  for (const [db,c,mode,,total,kept,cls] of rows) { (m.databases[db] ||= {})[c]={rule:mode,source:+total,kept:+kept,classified:cls==="1"}; }
  fs.writeFileSync(process.argv[4], JSON.stringify(m,null,2));' "$(winpath "$WORK/plan.tsv")" "$STAMP" "$SOURCE_HOST" "$(winpath "$OUT/MANIFEST.json")"
unc="$(awk -F'\t' '$7==0' "$WORK/plan.tsv" | wc -l | tr -d ' ')"
echo "Template written: $(winpath "$OUT")  ($(du -sh "$OUT/BlocksRootDb" | cut -f1) root, $(du -sh "$OUT/BlocksConfiguration" | cut -f1) configuration)"
echo "Report: $(winpath "$OUT/EXPORT-REPORT.txt")   unclassified collections: $unc"
