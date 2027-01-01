#!/usr/bin/env bash
# Match original construct names even on the first migration, when the old
# stack has no WorkerRevision or ReviewRevision outputs.
set -euo pipefail
aws cloudformation list-stack-resources --stack-name GitHubAgentStack --output json |
  jq -e '
    [.StackResourceSummaries[]
     | select(.ResourceType == "AWS::ECS::TaskDefinition")
     | select(.LogicalResourceId | test("^(AgentTask|ReviewAgentTask|DiagnosticAgentTask)"))
     | {name:.LogicalResourceId, arn:.PhysicalResourceId}] | sort_by(.name)
     | if length == 0 or length == 3 then . else error("incomplete task revisions") end'
