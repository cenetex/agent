#!/usr/bin/env bash
# Called after validation and ECR login by Actions and the local deployment.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${REGISTRY:?ECR registry required}"
: "${BUILD_TAG:?Unique build tag required}"
ECR_REPO=github-agent
ECR_REVIEW_REPO=github-agent-review
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

if ! aws cloudformation describe-stacks --stack-name GitHubAgentStack \
    --query 'Stacks[0].StackStatus' --output text > "$scratch/status" 2> "$scratch/error"; then
  # Never synthesize a registries-only update for a live stack.
  grep -q 'Stack with id GitHubAgentStack does not exist' "$scratch/error" || {
    cat "$scratch/error" >&2
    exit 1
  }
  (cd infra && npx cdk deploy --require-approval never -c registriesOnly=true)
fi
scripts/task-revisions.sh > "$scratch/previous.json"
aws ecr describe-repositories --repository-names "$ECR_REPO" "$ECR_REVIEW_REPO" >/dev/null

worker="$REGISTRY/$ECR_REPO:$BUILD_TAG"
review="$REGISTRY/$ECR_REVIEW_REPO:$BUILD_TAG"
docker build --platform linux/amd64 --load --provenance=false -t "$worker" agent
docker build --platform linux/amd64 --load --provenance=false -t "$review" -f agent/Dockerfile.review agent
docker run --rm --entrypoint /bin/bash "$worker" -ec \
  'source /lib/common.sh; configure_codex_openrouter task; check_codex_task_sandbox'
docker run --rm --entrypoint /bin/bash "$review" -ec \
  'bash -n /review-entrypoint.sh; codex --version; jq -e . /lib/review-findings.schema.json >/dev/null'

publish() {
  local digest
  docker push "$1" >&2
  digest=$(aws ecr describe-images --repository-name "$2" --image-ids imageTag="$BUILD_TAG" \
    --query 'imageDetails[0].imageDigest' --output text)
  [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || return 1
  echo "${digest#sha256:}"
}
worker_digest=$(publish "$worker" "$ECR_REPO")
review_digest=$(publish "$review" "$ECR_REVIEW_REPO")
if ! (cd infra && npx cdk deploy --require-approval never --rollback \
    --parameters WorkerDigest="$worker_digest" --parameters ReviewDigest="$review_digest" \
    --outputs-file ../cdk-outputs.json); then
  scripts/task-revisions.sh > "$scratch/restored.json"
  diff -u "$scratch/previous.json" "$scratch/restored.json" || {
    echo "Rollback did not restore the previous task definitions. Inspect CloudFormation." >&2
    exit 1
  }
  echo "Release failed. Previous task revisions verified." >&2
  exit 1
fi
