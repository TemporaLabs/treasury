#!/usr/bin/env bash
# The ready gate: the one check that passes only when the full suite ran and passed.
#
# A draft pull request runs only the quick checks; the heavy jobs in ci.yml skip on a draft at job
# level and run when the pull request is marked ready for review and on every push after that.
# GitHub counts a skipped check as passing, so the heavy jobs cannot be the required checks
# themselves. This gate is: on a draft it passes at once; everywhere else it fails unless the quick
# checks and every heavy job ran and concluded `success`. `skipped` is a failure here, and so is a
# required job missing from NEEDS, so neither removing a job from the list nor
# switching it off with an `if:` gets past it. The gate's own job definition lives in ci.yml, which
# a pull request can change, so a change there is for its reviewers to read.
#
# An event can say "draft" about a pull request that has since been marked ready: a push moments
# before "ready for review" can leave only runs from the draft state. So a draft passes only when the
# pull request's live state, read from the API, still says draft; if it says otherwise, or cannot be
# read, the gate fails.
#
# The one exception is `attest`: it runs only where the tree carries the package, so it may be
# skipped only when the detector answered "no" and `check` passed. No answer is not "no".
#
# ci.yml runs this file as it is on the BASE commit of a pull request, so a pull request cannot
# loosen the gate that judges it.
#
# Input (environment):
#   DRAFT     "true" when the event shows a draft pull request, anything else otherwise
#   LIVE_DRAFT  with DRAFT=true: the pull request's `draft` as the API reads it now
#   NEEDS     the required jobs' results as ready-gate-wait.sh prints them (the shape of `toJSON(needs)`)
#   PACKAGES  what detect-package.sh says of the head tree ("yes" when it carries the package)
# Exit 0 = pass, 1 = fail; the reason is printed either way.
set -euo pipefail

# Every job the gate requires: the quick checks too, since on a ready pull request this is the one
# required check and a failed `quick` must not merge behind it.
REQUIRED="quick check types cli-exit attest"

if [ "${DRAFT:-}" = "true" ]; then
  if [ "${LIVE_DRAFT:-}" != "true" ]; then
    echo "fail: this run is from the draft state, but the pull request's live draft flag reads '${LIVE_DRAFT:-unreadable}', not 'true'; convert it to draft and mark it ready again, or push, to run the full suite"
    exit 1
  fi
  echo "pass: a draft runs only the quick checks; mark it ready for review to run the full suite"
  exit 0
fi

python3 - "$REQUIRED" <<'PY'
import json, os, sys

required = sys.argv[1].split()
try:
    needs = json.loads(os.environ.get("NEEDS") or "")
except ValueError:
    print("fail: NEEDS is not the job's needs as JSON")
    sys.exit(1)
if not isinstance(needs, dict):
    print("fail: NEEDS is not the job's needs as JSON")
    sys.exit(1)
packages = os.environ.get("PACKAGES", "")

bad, ok = [], []
for job in required:
    if job not in needs:
        bad.append(f"{job} is not in the gate's needs")
        continue
    result = (needs[job] or {}).get("result")
    if result == "success":
        ok.append(job)
    elif job == "attest" and result == "skipped" and packages == "no" and needs.get("check", {}).get("result") == "success":
        ok.append("attest (skipped: this tree carries no package)")
    else:
        bad.append(f"{job} {result}")

if bad:
    print("fail: " + "; ".join(bad))
    sys.exit(1)
print("pass: every required job ran and passed: " + ", ".join(ok))
PY
