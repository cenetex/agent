#!/usr/bin/env bash
# Execute the actual publisher function, with only network effects stubbed.
set -Eeuo pipefail
cd "$(dirname "$0")/.."
source <(sed -n '/^merge_ready_pr() {/,/^}/p' entrypoint.sh)
HEAD_SHA=$(printf '%040d' 1)
IS_PR=false
ISSUE_NUMBER=432198
TASK_ID=task-fixture
ARTIFACTS_BUCKET=fixture
WORKFLOW_ORIGINS_BUCKET=fixture-origin
SELF_MERGE_ENABLED=true
PR=432199
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"; rm -f "/tmp/pr-merge-${PR}.json" "/tmp/pr-merge-${PR}.err"' EXIT
get_pr_head_sha() { echo "$HEAD_SHA"; }
check_acceptance_criteria() { [[ ${WORKER_INVALID:-false} != true ]]; }
sleep() { :; }
aws() { echo '{"source_version":1}'; }
node() {
  [[ "$1" == /lib/merge-gate.cjs && "$2" == owner/repo && "$3" == "$PR" && "$4" == "$HEAD_SHA" && "$5" == "$ISSUE_NUMBER" ]]
  read -r origin || :
  [[ "$origin" == '{"source_version":1}' ]]
  printf 'gate\n' >>"$TMP/calls"
  if [[ ${WORKER_INVALID:-false} == true ]]; then [[ "$6" == invalid ]]; fi
  if [[ "$CASE" == deny || "$CASE" == retry && $(grep -c '^gate$' "$TMP/calls") -gt 1 ]]; then
    echo '{"allowed":false,"reason":"fixture acceptance missing"}'
    return 2
  fi
  echo '{"allowed":true}'
}
gh() {
  [[ "$*" == "api --method PUT repos/owner/repo/pulls/$PR/merge -f merge_method=squash -f sha=$HEAD_SHA" ]]
  printf 'merge\n' >>"$TMP/calls"
  if [[ "$CASE" == retry ]]; then echo '{"merged":false}'; return 1; fi
  echo '{"merged":true}'
}
CASE=deny WORKER_INVALID=true
: >"$TMP/calls"
status=0
merge_ready_pr "$PR" owner/repo "$HEAD_SHA" || status=$?
[[ "$status" == 3 && "$MERGE_BLOCK_REASON" == 'fixture acceptance missing' && $(cat "$TMP/calls") == gate ]]
CASE=allow WORKER_INVALID=false
: >"$TMP/calls"
merge_ready_pr "$PR" owner/repo "$HEAD_SHA"
[[ $(cat "$TMP/calls") == $'gate\nmerge' ]]
CASE=retry
: >"$TMP/calls"
status=0
merge_ready_pr "$PR" owner/repo "$HEAD_SHA" || status=$?
[[ "$status" == 3 && $(cat "$TMP/calls") == $'gate\nmerge\ngate' ]]
echo 'actual shell publisher: missing acceptance, success, retry-revalidation passed'
