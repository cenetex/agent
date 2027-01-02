# GitHub Agent

An AI developer for GitHub. It takes an issue or pull request, makes the change
on a branch, opens or updates a pull request, waits for normal CI, and merges the
green result. A merge to `main` deploys the service automatically.

## Quick start

1. Add the `agent` label to an issue or pull request.
2. The agent changes the label to `agent:running` and starts work.
3. For an issue, it creates a branch and pull request. For a pull request, it
   updates the existing branch.
4. It waits for CI.
5. If CI is green and GitHub accepts the merge, it squash-merges the pull
   request. If GitHub refuses, the pull request stays open and the issue changes
   to `agent:waiting` with the reason.

No second AI review, approval label, protected-file form, hold timer, or custom
merge queue is part of this path.

## Engineering model

The system follows a short contract:

- A clear user request authorizes normal development work.
- Every code change is visible in a branch and pull request.
- Tests, repository rules, and deployment health are the machine checks.
- Agents may create and update pull requests, merge green work, deploy, verify,
  and roll back.
- GitHub is the audit log. Extra evidence bundles and approval labels are not
  required.
- Ask a human only for a decision the agent cannot safely reverse or infer.

The pull request is a useful collaboration surface, not a paperwork gate.

## Live flow

```text
request -> branch -> pull request -> CI -> merge -> deploy -> health check
                                      \
                                       -> leave open with a useful reason
```

Repository rules remain authoritative. The agent never bypasses a failed check
or a merge rejection. It also keeps model workers isolated from GitHub and AWS
credentials; a trusted broker publishes their verified patch.

## Labels

- `agent` starts or resumes work.
- `diagnose` starts a read-only production diagnosis.
- `agent:running` means work is active.
- `agent:waiting` means the agent needs input, green CI, or a merge blocker fixed.
- `agent:failed` means the run failed.
- `agent:succeeded` means the requested work completed.
- `status:blocked` means execution cannot currently start, for example because
  credits are unavailable.

Legacy `review:*` and `merge:*` labels are not required by the live flow.

## Active architecture

- The webhook Lambda receives GitHub App events and launches work.
- The agent Fargate task runs the coding worker and trusted publication broker.
- The diagnostic Fargate task has read-only CloudWatch access.
- CI runs on pull requests and `main`.
- The agent calls GitHub's merge API only after it sees green CI.
- A push to `main` starts the deployment workflow.
- Cleanup, task health, credit, digest, and QA jobs continue to run.

The old scheduled review and merge-triage rules are disabled. Their code remains
temporarily for rollback and can be deleted after the direct flow has run cleanly
in production.

See [docs/architecture.md](./docs/architecture.md) for the component map and
[SECURITY.md](./SECURITY.md) for credential isolation.

## Deployment

`CI` validates pull requests. On a push to `main`, `Deploy` validates and publishes
both images under unique build tags. It passes the immutable ECR digests as
`WorkerDigest` and `ReviewDigest` to CloudFormation. The first deployment creates
the registries first. Never run a registries-only update on an existing stack.

Two isolated Fargate tasks check the worker sandbox and review tools with empty
task roles. Both must exit successfully on the expected digests before any
production revision changes. A failed update rolls back through CloudFormation.
The workflow compares the restored worker, review and diagnostic definitions with
the pre-deploy snapshot. The previous revisions and tagged ECR images are retained.
Operators should retire obsolete tags only after checking the retained revisions.
The deployment role needs CloudFormation stack and resource listing and ECR
repository and image read access, in addition to its existing push and deploy grants.

The daily canary logs `dispatched` and `completed` separately. A waiting canary
shows that dispatch worked and alerts on the incomplete task.

The CDK stack runs agent tasks in public subnets (`usePublicSubnets` in
`infra/cdk.json`). This avoids a NAT gateway and four interface endpoints,
which cost about $93 a month even when no task runs. Tasks still have no
inbound access. To use private subnets, pass `-c usePublicSubnets=false`.

## Feedback and merge decisions

The broker records the original task for each published PR. The close webhook
uses that repository-scoped pointer and the immutable payload, including when
the worker has not yet exited. It stores one example per PR in a rolling index
and records the exact S3 key. New issue tasks read at most three examples per
outcome. The private task artifact `feedback-usage.json` contains numeric selected
and loaded counts. Daily canaries stay out of the example pool.

For one repository, sync the private artifacts under `tasks/OWNER/REPO/` with
only `*/feedback-usage.json`, `*/feedback-result.json` and `*/usage-task-*.json`
included. Fetch `feedback-examples/OWNER/REPO/issue/index.json` separately.
Run `node scripts/feedback-metrics.mjs TASK_DIRECTORY index.json` offline.
The report groups by initial model and whether the first issue run loaded
examples. It counts known first-attempt CI results and sums input plus output
across observed attempts and PR redispatches per metered merge. Pending and
missing measurements stay unknown. The report covers the retained task window
and rolling 100-entry index. Cohort differences are descriptive.

Issue and PR tasks evaluate the same paginated check runs and commit statuses.
Required checks must succeed. Only the explicitly advisory Swarm lockfile check
can fail without blocking, unless branch protection makes it mandatory. An
unreadable check policy or changed head blocks automatic merging. The merge
request also includes the checked SHA.

## Per-repository configuration

Repositories can add `.github/AGENT.md`:

```yaml
model: z-ai/glm-5.2
conventions: |
  - Add tests for behavior changes.
  - Match the existing style.
instructions: |
  Prefer the smallest change that completely solves the request.
```

Configuration should describe how to build the software, not add a parallel
approval process.

## GitHub App permissions

The app needs:

- Contents: read/write
- Issues: read/write
- Pull requests: read/write
- Workflows: read/write
- Commit statuses: read-only
- Checks: read-only
- Metadata: read-only

These permissions allow it to publish branches, create pull requests, read CI,
merge accepted changes, and change workflows when requested.

## Local verification

```bash
npm ci
cd infra
npm ci
npm run build
npm test
cd ../agent
npm ci
npm run build
bash -n entrypoint.sh
```

## Troubleshooting

- If work does not start, confirm the GitHub App is installed and the `agent`
  label exists.
- If a green pull request stays open, read the agent comment and GitHub's merge
  status. Repository rules are the final authority.
- If checks cannot be read, grant the App read access to checks and commit
  statuses, then re-add `agent`.
- If a task fails, fix the reported problem and re-add `agent`.
- For runtime failures, add `diagnose` or inspect the webhook and task logs in
  CloudWatch.

## Pilot publication gate (RATi Workflow)

Automatic publication always rechecks the exact GitHub PR head and current CI before a merge request. The planned first target is `cenetex/agent`, with its base policy included here. No repository is enrolled by default. The main Deploy workflow runs `scripts/release-pair.sh`, which performs a full CDK deploy as well as a paired image release, so merging this PR would provision the origin bucket and IAM even without enrollment. Review that infrastructure separately before merging. Repositories keep their existing ungoverned CI lane until the operator provisions the origin store and explicitly enrolls them using the trusted CDK context `ratiWorkflowRepos` (comma-separated full repo names). A branch or task cannot enroll or de-enroll itself. Enroll only after adding the reviewed destination policy, testing on a staging repository, and provisioning the durable origin store. Existing or pre-enrollment PRs without an origin stay open for manual review; the broker never reconstructs an enrolled origin from an edited PR.

The canonical destination file `.github/rati-workflow.json` permits `{"version":1,"mode":"legacy-ci"}` for work with no source or PR checklist. A checked Markdown box is still a criterion, not proof. `receipt-required` requires `context` and `app_id` for a separate trusted evaluator app (not this publisher app or the generic GitHub Actions identity). The current local GitHub adapter reads a successful check-run summary with `schema: "rati.software.acceptance.v1"`, `repo`, `pr`, `head`, `base`, `baseRef`, `policyDigest`, `sourceDigest`, `criteriaDigest`, and `outcome: "pass"`. SHA-256 digests bind the exact policy bytes, `JSON.stringify({origin,sources})`, and ordered source checklist items, respectively. This is an adapter-specific format pending the shared RATi receipt envelope/verifier; there is no deployed interoperable evaluator yet.

An enrolled immutable origin holds only task/PR/issue identifiers, original checklist obligation, linked issue identifiers, and the original title and body digests. Only the initial successful, broker-created issue PR may conditionally create that record. The durable origin-only S3 bucket has versioning, conditional writes, no automatic expiry, and no broker deletion permission; ordinary task payloads retain their existing 30-day cleanup. Older records require reviewed migration, not regeneration. Changed source titles or bodies also remain open for fresh reviewed integration; an old green head cannot authorize a different source. The separate origin does not prove that a human or evaluator satisfied a criterion. The archive bucket and its conditional-write/delete-deny bucket policy both retain on CloudFormation removal and replacement. Roll back the runtime or disable enrollment separately from the archive: do not remove its guard as part of rollback. If a stack is removed or replaced, reconcile/import the retained resources before another deployment; any archive retirement or change to retention requires separate, deliberate operator authorization. Retain is not an Object Lock guarantee against an account administrator changing policy.

Receipt-required work **never directly merges via REST**: even strict, non-bypassable expected-App rules and a last-moment recheck do not atomically bind a changing base or issue source when the same head remains up to date. The gate reports verified receipt readiness but leaves the PR open until a native merge queue can verify the actual merge-group integration or a separately reviewed manual integration occurs. Before expanding enrollment, provision that evaluator and branch policy, test missing/stale/revised receipts and ensure the selected publishing token cannot bypass server policy. No model-generated `/tmp/criteria-check.json` can authorize a merge (negative reports are advisory vetoes). Enrolled legacy direct merge is limited to the active broker lane; alternate maintenance gateways stay open for review rather than losing a live worker veto. Manual GitHub operations and unenrolled repositories are outside this governed promise.
