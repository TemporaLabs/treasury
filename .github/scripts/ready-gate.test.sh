#!/usr/bin/env bash
# Offline proof that the ready gate (ready-gate.sh) passes what it should and goes red on the rest.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
gate="$here/ready-gate.sh"

ok='{"result":"success","outputs":{}}'
all() { # check types cli-exit attest results (quick passed)
  printf '{"quick":{"result":"success"},"check":{"result":"%s","outputs":{"packages":"yes"}},"types":{"result":"%s"},"cli-exit":{"result":"%s"},"attest":{"result":"%s"}}' "$1" "$2" "$3" "$4"
}

pass=0 fail=0
expect() { # name want(0|1) draft packages needs-json [live-draft, default true]
  local name="$1" want="$2" out got
  out=$(DRAFT="$3" PACKAGES="$4" NEEDS="$5" LIVE_DRAFT="${6-true}" bash "$gate" 2>&1); got=$?
  if [ "$got" = "$want" ]; then pass=$((pass + 1)); else fail=$((fail + 1)); echo "FAIL: $name (exit $got, want $want): $out"; fi
}

expect "draft event, pull request now ready, fails"     1 true  ""  "" false
expect "draft event, live state unreadable, fails"     1 true  ""  "" ""
expect "draft event, live state not a flag, fails"     1 true  ""  "" null
expect "draft passes with nothing run"                 0 true  ""  ""
expect "draft passes even with failures"               0 true  yes "$(all failure failure failure failure)"
expect "ready, everything passed"                      0 false yes "$(all success success success success)"
expect "push (not a pull request), everything passed"  0 ""    yes "$(all success success success success)"
expect "check failed"                                  1 false yes "$(all failure success success skipped)"
expect "types failed"                                  1 false yes "$(all success failure success success)"
expect "cli-exit failed"                               1 false yes "$(all success success failure success)"
expect "attest failed"                                 1 false yes "$(all success success success failure)"
expect "check skipped (a job switched off) fails"      1 false yes "$(all skipped success success skipped)"
expect "types skipped fails"                           1 false yes "$(all success skipped success success)"
expect "cli-exit cancelled fails"                      1 false yes "$(all success success cancelled success)"
expect "attest skipped while the package is present"   1 false yes "$(all success success success skipped)"
expect "attest skipped, no package in the tree"        0 false no  '{"quick":{"result":"success"},"check":{"result":"success"},"types":{"result":"success"},"cli-exit":{"result":"success"},"attest":{"result":"skipped"}}'
expect "attest skipped, no answer on the package"       1 false "" "$(all success success success skipped)"
expect "attest skipped, a garbled answer on the package" 1 false error "$(all success success success skipped)"
expect "attest skipped, no package, but check failed"  1 false no  '{"quick":{"result":"success"},"check":{"result":"failure"},"types":{"result":"success"},"cli-exit":{"result":"success"},"attest":{"result":"skipped"}}'
expect "a heavy job dropped from needs"                1 false yes "{\"quick\":$ok,\"check\":$ok,\"types\":$ok,\"attest\":$ok}"
expect "quick failed"                                  1 false yes "{\"quick\":{\"result\":\"failure\"},\"check\":$ok,\"types\":$ok,\"cli-exit\":$ok,\"attest\":$ok}"
expect "quick dropped from needs"                      1 false yes "{\"check\":$ok,\"types\":$ok,\"cli-exit\":$ok,\"attest\":$ok}"
expect "needs empty"                                   1 false yes '{}'
expect "needs not JSON"                                1 false yes 'nope'
expect "needs missing"                                 1 false yes ''
expect "draft flag is exactly true, not truthy"        1 TRUE  yes "$(all failure success success success)"

echo "ready gate: $pass passed, $fail failed"
[ "$fail" = 0 ]
