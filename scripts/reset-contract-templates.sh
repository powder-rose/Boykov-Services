#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
cd "$(dirname -- "${BASH_SOURCE[0]}")/.."
[[ "$EUID" == 0 && "$PWD" == /opt/boykov-services ]] || { echo CONTRACT_RESET_REQUIRES_PRODUCTION_ROOT; exit 1; }
[[ $# == 2 && ( "$1" == check || "$1" == apply ) ]] || {
    echo 'Usage: bash scripts/reset-contract-templates.sh check|apply /root/boykov-contracts-new'
    exit 2
}
mode=$1
source_dir=$(realpath -e -- "$2")
[[ "$source_dir" == /root/boykov-contracts-new && -d "$source_dir" ]] || {
    echo CONTRACT_RESET_WRONG_INPUT_DIRECTORY
    exit 1
}

volume=$(docker compose config --format json | python3 -c '
import json, sys
data=json.load(sys.stdin)["volumes"]["platform-data"]
if data.get("external") is not True:
    raise SystemExit("CONTRACT_RESET_REQUIRES_EXTERNAL_VOLUME")
print(data["name"])
')
for service in documents app; do
    container=$(docker compose ps -q "$service")
    [[ -n "$container" ]] || { printf 'CONTRACT_RESET_SERVICE_NOT_RUNNING=%s\n' "$service"; exit 1; }
    mounted=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{.Name}}{{end}}{{end}}' "$container")
    [[ "$mounted" == "$volume" ]] || { printf 'CONTRACT_RESET_VOLUME_MISMATCH=%s\n' "$service"; exit 1; }
done

run_reset() {
    docker compose run --rm -T --no-deps -v "$source_dir:/template-input:ro" +        documents python -m worker.reset_contract_templates "$1" /template-input
}

docker compose build documents
run_reset check
if [[ "$mode" == check ]]; then exit 0; fi

stopped_documents=0
resume_services() {
    local code=$?
    if [[ "$code" != 0 ]]; then
        if [[ "$stopped_documents" == 1 ]]; then
            docker compose up -d --no-deps --no-build --wait --wait-timeout 120 documents || true
        fi
        docker compose start app || true
        printf 'CONTRACT_RESET_FAILED_EXIT=%s\n' "$code"
    fi
}
trap resume_services EXIT
docker compose stop app
for attempt in $(seq 1 30); do
    jobs=$(docker compose exec -T documents python - <<'PY'
import sqlite3
with sqlite3.connect('file:/app/data/contracts/jobs.sqlite?mode=ro', uri=True) as db:
    print(db.execute("SELECT COUNT(*) FROM jobs WHERE status IN ('queued','running')").fetchone()[0])
PY
)
    if [[ "$jobs" == 0 ]]; then break; fi
    sleep 3
done
[[ "$jobs" == 0 ]] || { echo CONTRACT_RESET_QUEUE_BUSY; exit 1; }
docker compose stop documents
stopped_documents=1
report=$(run_reset apply)
expected=$(printf '%s\n' "$report" | awk '/^TEMPLATE=/{print}')
[[ "$(printf '%s\n' "$expected" | awk '/^TEMPLATE=/{count++} END{print count+0}')" == 6 ]] || {
    echo CONTRACT_RESET_CATALOG_INCOMPLETE
    exit 1
}
docker compose up -d --no-deps --no-build --wait --wait-timeout 120 documents
actual=$(docker compose exec -T documents python -m worker.reset_contract_templates verify)
[[ "$actual" == "$expected" ]] || { echo CONTRACT_RESET_TEMPLATE_MISMATCH_AFTER_RESTART; exit 1; }
printf '%s\n' "$actual"
docker compose up -d --no-deps --no-build --wait --wait-timeout 120 app
trap - EXIT

python3 - <<'PY'
from pathlib import Path
import re
root = Path('/root/boykov-services-backups')
if root.is_symlink():
    raise SystemExit('CONTRACT_RESET_UNEXPECTED_ARCHIVE_ROOT')
removed = 0
if root.is_dir():
    for folder in sorted(root.iterdir()):
        if (not re.fullmatch(r'contract-templates-[A-Za-z0-9]{8}', folder.name)
                or folder.is_symlink() or not folder.is_dir()):
            continue
        for name in ('documents.zip', 'source-commit.txt', 'rollback-images.sh'):
            path = folder / name
            if path.is_file() and not path.is_symlink():
                path.unlink()
                if name == 'documents.zip':
                    print(f'REMOVED_CONTRACT_ARCHIVE={path}')
                    removed += 1
        if not any(folder.iterdir()):
            folder.rmdir()
print(f'CONTRACT_ARCHIVES_REMOVED={removed}')
PY
printf 'CONTRACT_RESET=OK\n'
