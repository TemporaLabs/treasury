#!/usr/bin/env bash
# Wait for this run's jobs and print them in the shape of `toJSON(needs)`, for ready-gate.sh to judge.
#
# The gate job has no `needs:`. GitHub creates a job that needs others only after they finish, so until then the draft
# run's green check of the same name stood at the head. The gate job starts with the run and waits here instead.
#
# It stops as soon as every required job has finished, or one has ended any way other than success (`attest` may be
# skipped: ready-gate.sh decides whether that is right), or the deadline passes. It judges nothing: a job that has not
# finished is printed as such, a job that never appeared is left out, and ready-gate.sh fails both.
#
# Input (environment): GITHUB_REPOSITORY, GITHUB_RUN_ID, GH_TOKEN; POLL_S and DEADLINE_S for the tests.
set -euo pipefail

REQUIRED="quick check types cli-exit attest"
POLL_S="${POLL_S:-15}"
end=$(( SECONDS + ${DEADLINE_S:-2100} ))

while :; do
  # A read that fails is tried again; until one succeeds no job is known, which ready-gate.sh fails.
  jobs=$(gh api --paginate "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/jobs?filter=latest&per_page=100" \
    --jq '.jobs[] | [.name, .status, (.conclusion // "")] | @tsv') || jobs=""
  out=$(JOBS="$jobs" python3 - "$REQUIRED" <<'PY'
import json, os, sys

rows = [line.split("\t") for line in os.environ["JOBS"].splitlines() if line]
needs, over, waiting = {}, False, False
for key in sys.argv[1].split():
    # A matrix job is one row per leg, named "key (values)".
    legs = [r for r in rows if r[0] == key or r[0].startswith(key + " (")]
    if not legs:
        waiting = True
        continue
    bad = [r[2] for r in legs if r[1] == "completed" and r[2] != "success"]
    if any(not (key == "attest" and c == "skipped") for c in bad):
        over = True
    if bad:
        needs[key] = {"result": bad[0] or "none"}
    elif any(r[1] != "completed" for r in legs):
        needs[key] = {"result": "unfinished"}
    else:
        needs[key] = {"result": "success"}
    if any(r[1] != "completed" for r in legs):
        waiting = True
print("done" if over or not waiting else "wait")
print(json.dumps(needs))
PY
  )
  state=${out%%$'\n'*}
  if [ "$state" = "done" ] || [ "$SECONDS" -ge "$end" ]; then
    printf '%s\n' "${out#*$'\n'}"
    exit 0
  fi
  sleep "$POLL_S"
done
