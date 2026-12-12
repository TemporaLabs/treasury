#!/usr/bin/env bash
# Offline proof that ready-gate-wait.sh and ready-gate.sh together pass only a run whose required jobs all succeeded.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# A stand-in `gh`: it answers each call with the next file of $tmp/answers, then repeats the last.
cat > "$tmp/gh" <<'GH'
#!/usr/bin/env bash
n=$(( $(cat "$STUB/n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STUB/n"
f="$STUB/answers/$n"; [ -f "$f" ] || f=$(ls "$STUB"/answers/* | sort -V | tail -1)
[ "$(cat "$f")" = "ERROR" ] && exit 1
cat "$f"
GH
chmod +x "$tmp/gh"

row() { printf '%s\t%s\t%s\n' "$1" "${3:-completed}" "$2"; }
run() { # quick check types-leg-1 types-leg-2 cli-exit attest
  row quick "$1"; row check "$2"; row "types (20)" "$3"; row "types (22)" "$4"; row "cli-exit (22)" "$5"; row attest "$6"
  row ready-gate "" in_progress
}
green() { run success success success success success success; }
running() { row quick success; row check "" in_progress; row "types (20)" success; row "types (22)" success; row "cli-exit (22)" success; }

pass=0 fail=0
expect() { # name want(0|1) packages answer...
  local name="$1" want="$2" packages="$3" i=0 needs out got a
  shift 3
  rm -rf "$tmp/answers" "$tmp/n"; mkdir "$tmp/answers"
  for a in "$@"; do i=$((i + 1)); printf '%s\n' "$a" > "$tmp/answers/$i"; done
  needs=$(PATH="$tmp:$PATH" STUB="$tmp" GITHUB_REPOSITORY=o/r GITHUB_RUN_ID=1 POLL_S=0 DEADLINE_S=2 bash "$here/ready-gate-wait.sh")
  out=$(DRAFT=false PACKAGES="$packages" NEEDS="$needs" bash "$here/ready-gate.sh" 2>&1); got=$?
  if [ "$got" = "$want" ]; then pass=$((pass + 1)); else fail=$((fail + 1)); echo "FAIL: $name (exit $got, want $want): $out / $needs"; fi
}

expect "everything passed"                          0 yes "$(green)"
expect "waits for a running job, then passes"       0 yes "$(running)" "$(running)" "$(green)"
expect "a read error is tried again"                0 yes ERROR "$(green)"
expect "attest skipped, no package in the tree"     0 no  "$(run success success success success success skipped)"
expect "attest skipped while the package is present" 1 yes "$(run success success success success success skipped)"
expect "attest skipped and the detector gave no answer" 1 "" "$(run success success success success success skipped)"
expect "quick failed"                               1 yes "$(run failure success success success success success)"
expect "one matrix leg failed"                      1 yes "$(run success success success failure success success)"
expect "one matrix leg still running at the deadline" 1 yes "$(green | sed 's/^types (22)\tcompleted\tsuccess/types (22)\tin_progress\t/')"
expect "cli-exit cancelled"                         1 yes "$(run success success success success cancelled success)"
expect "check skipped"                              1 no  "$(run success skipped success success success skipped)"
expect "attest never appears"                       1 yes "$(green | grep -v '^attest')"
expect "the jobs cannot be read at all"             1 yes ERROR

echo "ready gate wait: $pass passed, $fail failed"
[ "$fail" = 0 ]
