#!/usr/bin/env bash
# Exercise the same deployment path without a daemon, credentials or network.
set -euo pipefail
cd "$(dirname "$0")/.."
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
export PATH="$fixture:$PATH" REGISTRY=test BUILD_TAG=test TRACE="$fixture/trace"
cat > "$fixture/aws" <<'MOCK'
#!/usr/bin/env bash
echo "$*" >> "$TRACE"
case "$1 $2" in
  "cloudformation list-stack-resources")
    echo '{"StackResourceSummaries":[
      {"ResourceType":"AWS::ECS::TaskDefinition","LogicalResourceId":"AgentTaskA","PhysicalResourceId":"worker:1"},
      {"ResourceType":"AWS::ECS::TaskDefinition","LogicalResourceId":"ReviewAgentTaskB","PhysicalResourceId":"review:1"},
      {"ResourceType":"AWS::ECS::TaskDefinition","LogicalResourceId":"DiagnosticAgentTaskC","PhysicalResourceId":"diagnostic:1"}
    ]}' ;;
  "ecr describe-images") printf "sha256:%064d\n" 1 ;;
  "cloudformation describe-stacks"|"ecr describe-repositories") ;;
  *) exit 2 ;;
esac
MOCK
cat > "$fixture/docker" <<'MOCK'
#!/usr/bin/env bash
echo "docker $*" >> "$TRACE"
if [[ "$1" == run && "$*" == *github-agent-review* && "$CASE" == sick ]]; then exit 1; fi
MOCK
cat > "$fixture/npx" <<'MOCK'
#!/usr/bin/env bash
echo "npx $*" >> "$TRACE"
[[ "$CASE" != rollback ]]
MOCK
chmod +x "$fixture"/{aws,docker,npx}
if CASE=sick scripts/release-pair.sh; then exit 1; fi
if grep -qE 'docker push|npx cdk' "$TRACE"; then exit 1; fi
: > "$TRACE"
if CASE=rollback scripts/release-pair.sh 2>"$fixture/error"; then exit 1; fi
grep -q 'Previous task revisions verified' "$fixture/error"
[[ $(grep -c 'cloudformation list-stack-resources' "$TRACE") == 2 ]]
: > "$TRACE"
CASE=success scripts/release-pair.sh
[[ $(grep -c 'docker push' "$TRACE") == 2 ]]
grep -q 'npx cdk deploy .*--rollback .*WorkerDigest=.*ReviewDigest=' "$TRACE"
