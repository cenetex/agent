import {
  S3Client,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import {
  SSMClient,
  GetParameterCommand,
} from "@aws-sdk/client-ssm";
import { CloudWatchClient, PutMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import { TaskMetadata } from "../types";
import { getInstallationToken, type GitHubAppConfig } from "../types";
import type {
  CrossReference,
  FailedIssue,
  FailedPullRequest,
  FailureSnapshot,
} from "./types";

const s3 = new S3Client({});
const ssm = new SSMClient({});
const cloudwatch = new CloudWatchClient({});

const ARTIFACTS_BUCKET = process.env.ARTIFACTS_BUCKET!;
const GITHUB_APP_ID_PARAM = process.env.GITHUB_APP_ID_PARAM!;
const GITHUB_APP_PRIVATE_KEY_PARAM = process.env.GITHUB_APP_PRIVATE_KEY_PARAM!;

async function getParameter(name: string): Promise<string> {
  const resp = await ssm.send(
    new GetParameterCommand({ Name: name, WithDecryption: true })
  );
  return resp.Parameter?.Value ?? "";
}

async function getMonitoredRepos(): Promise<string[]> {
  const configured = (process.env.MONITORED_REPOS ?? "").split(",").map(repo => repo.trim()).filter(Boolean);
  const aliases = new Map<string, string>();
  const parameter = process.env.COLLECTOR_REPO_ALIASES_PARAM;
  if (parameter) {
    try {
      const value: unknown = JSON.parse(await getParameter(parameter));
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("Expected a repository alias map");
      }
      const slug = /^[a-z0-9-]+\/(?!\.{1,2}$)[a-z0-9_.-]+$/i;
      for (const [source, target] of Object.entries(value)) {
        if (!slug.test(source) || typeof target !== "string" || !slug.test(target)) {
          throw new Error("Expected repository aliases in owner/name format");
        }
        aliases.set(source.toLowerCase(), target);
      }
    } catch (error) {
      if (!(error instanceof Error && error.name === "ParameterNotFound")) throw error;
    }
  }
  const repos = new Map<string, string>();
  for (const repo of configured) {
    const target = aliases.get(repo.toLowerCase());
    const name = target ?? repo;
    if (target || !repos.has(name.toLowerCase())) repos.set(name.toLowerCase(), name);
  }
  return [...repos.values()];
}

async function githubRequest(
  path: string,
  token: string,
  init: RequestInit,
  expectedStatuses: number[]
): Promise<Response> {
  const response = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "github-agent-unblocker-collector",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });

  if (!expectedStatuses.includes(response.status)) {
    const responseBody = await response.text();
    throw new Error(
      `GitHub API ${init.method ?? "GET"} ${path} failed with ${response.status}: ${responseBody}`
    );
  }

  return response;
}

interface S3ReadCounts {
  listAttempted: number;
  listSucceeded: number;
  getAttempted: number;
  getSucceeded: number;
}

type CandidateStatus = "failed" | "waiting";

async function getTaskMetadata(
  metadataKey: string,
  counts: S3ReadCounts
): Promise<TaskMetadata | null> {
  try {
    counts.getAttempted++;
    const result = await s3.send(
      new GetObjectCommand({
        Bucket: ARTIFACTS_BUCKET,
        Key: metadataKey,
      })
    );

    counts.getSucceeded++;
    if (!result.Body) return null;

    const content = await result.Body.transformToString();
    return JSON.parse(content) as TaskMetadata;
  } catch (error) {
    console.error(`Failed to get metadata ${metadataKey}:`, error);
    return null;
  }
}

async function findLatestTasks(
  repo: string,
  candidates: Map<number, CandidateStatus>,
  counts: S3ReadCounts
): Promise<Map<number, TaskMetadata>> {
  const latest = new Map<number, TaskMetadata>();
  if (!candidates.size) return latest;

  let continuationToken: string | undefined;
  try {
    do {
      counts.listAttempted++;
      const page = await s3.send(new ListObjectsV2Command({
        Bucket: ARTIFACTS_BUCKET,
        Prefix: `tasks/${repo}/`,
        ContinuationToken: continuationToken,
        MaxKeys: 1000,
      }));
      counts.listSucceeded++;

      for (const { Key } of page.Contents ?? []) {
        if (!Key?.endsWith("/metadata.json")) continue;
        const task = await getTaskMetadata(Key, counts);
        if (!task) continue;
        const status = candidates.get(task.issue_number);
        if (!status || task.status !== status) continue;

        const previous = latest.get(task.issue_number);
        if (!previous || new Date(task.created_at) > new Date(previous.created_at)) {
          latest.set(task.issue_number, task);
        }
      }
      continuationToken = page.NextContinuationToken;
    } while (continuationToken);
  } catch (error) {
    console.error(`Failed to list tasks for ${repo}:`, error);
    // A later page may have the actual latest task.
    latest.clear();
  }
  return latest;
}

function failureDetails(task: TaskMetadata | undefined) {
  return {
    last_failure_task_id: task?.task_id ?? null,
    last_error_excerpt: typeof task?.error_message === "string"
      ? task.error_message.substring(0, 200) || null
      : null,
    error_category: task?.failure_category ?? null,
  };
}

interface LabeledItem {
  number: number;
  title: string;
  labels: Array<{ name: string }>;
  body: string | null;
  html_url: string;
  created_at: string;
  updated_at: string;
  pull_request?: unknown;
}

interface PullRequest extends LabeledItem {
  state: string;
  head: { sha: string };
  mergeable: boolean | null;
}

async function getAllIssuesWithLabel(
  repo: string,
  label: string,
  token: string
): Promise<LabeledItem[]> {
  const items = new Map<number, LabeledItem>();
  let page = 1;

  while (true) {
    try {
      const response = await githubRequest(
        `/repos/${repo}/issues?labels=${encodeURIComponent(label)}&state=open&per_page=100&page=${page}`,
        token,
        { method: "GET" },
        [200]
      );

      const issues = await response.json();
      if (!Array.isArray(issues) || issues.length === 0) break;

      for (const item of issues) items.set(item.number, item);

      if (issues.length < 100) break;
      page++;
    } catch (error) {
      console.error(`Error fetching issues for ${repo} page ${page}:`, error);
      break;
    }
  }

  return [...items.values()];
}

async function getLabeledPullRequests(
  repo: string,
  items: LabeledItem[],
  token: string
): Promise<PullRequest[]> {
  const numbers = new Set(items.filter(item => item.pull_request).map(item => item.number));
  const prs: PullRequest[] = [];
  for (const number of numbers) {
    try {
      const response = await githubRequest(`/repos/${repo}/pulls/${number}`, token, { method: "GET" }, [200]);
      const pr = await response.json() as PullRequest;
      if (pr.state === "open" && pr.labels.some(label => label.name === "agent:failed" || label.name === "agent:waiting")) {
        prs.push(pr);
      }
    } catch (error) {
      console.error(`Failed to fetch PR ${repo}#${number}:`, error);
    }
  }
  return prs;
}

async function getCheckRuns(
  repo: string,
  sha: string,
  token: string
): Promise<{ failed: string[]; pending: number; passed: number; total: number }> {
  const result = { failed: [] as string[], pending: 0, passed: 0, total: 0 };

  try {
    const [owner, name] = repo.split("/");
    const response = await githubRequest(
      `/repos/${owner}/${name}/commits/${sha}/check-runs?per_page=100`,
      token,
      { method: "GET" },
      [200]
    );

    const data = await response.json() as any;
    const runs = data.check_runs ?? [];

    for (const run of runs) {
      result.total++;
      if (run.status !== "completed") {
        result.pending++;
      } else if (
        run.conclusion === "failure" ||
        run.conclusion === "timed_out" ||
        run.conclusion === "cancelled"
      ) {
        result.failed.push(run.name);
      } else if (run.conclusion === "success") {
        result.passed++;
      }
    }
  } catch (error) {
    console.error(`Failed to get check runs for ${repo}@${sha}:`, error);
  }

  return result;
}

function parseBlockerReferences(
  body: string | null,
  repoOwner: string,
  repoName: string
): Array<{ issue_number: number; repo_owner: string; repo_name: string }> {
  if (!body) return [];

  const references: Array<{
    issue_number: number;
    repo_owner: string;
    repo_name: string;
  }> = [];

  // Same-repo: "Blocked by #123"
  const sameRepoMatches = body.matchAll(/(?:Blocked by)\s+#(\d+)/gi);
  for (const match of sameRepoMatches) {
    references.push({
      issue_number: parseInt(match[1], 10),
      repo_owner: repoOwner,
      repo_name: repoName,
    });
  }

  // Cross-repo: "Blocked by owner/repo#123"
  const crossRepoMatches = body.matchAll(
    /(?:Blocked by)\s+([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)#(\d+)/gi
  );
  for (const match of crossRepoMatches) {
    references.push({
      issue_number: parseInt(match[3], 10),
      repo_owner: match[1],
      repo_name: match[2],
    });
  }

  return references;
}

function parseFixesReferences(
  body: string | null,
  repoOwner: string,
  repoName: string
): Array<{ issue_number: number; repo_owner: string; repo_name: string }> {
  if (!body) return [];

  const references: Array<{
    issue_number: number;
    repo_owner: string;
    repo_name: string;
  }> = [];

  // Same-repo: "Fixes #123", "Closes #456"
  const sameRepoMatches = body.matchAll(/(?:Fixes|Closes|Resolves)\s+#(\d+)/gi);
  for (const match of sameRepoMatches) {
    references.push({
      issue_number: parseInt(match[1], 10),
      repo_owner: repoOwner,
      repo_name: repoName,
    });
  }

  // Cross-repo: "Fixes owner/repo#123"
  const crossRepoMatches = body.matchAll(
    /(?:Fixes|Closes|Resolves)\s+([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)#(\d+)/gi
  );
  for (const match of crossRepoMatches) {
    references.push({
      issue_number: parseInt(match[3], 10),
      repo_owner: match[1],
      repo_name: match[2],
    });
  }

  return references;
}

async function collectFailureData(
  repos: string[],
  appConfig: GitHubAppConfig,
  counts: S3ReadCounts
): Promise<FailureSnapshot> {
  const snapshot: FailureSnapshot = {
    snapshot_id: `snapshot_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
    collected_at: new Date().toISOString(),
    repos: {},
  };

  for (const repo of repos) {
    console.log(`Collecting failure data for ${repo}...`);
    const [owner, name] = repo.split("/");

    try {
      const token = await getInstallationToken(owner, name, appConfig);

      // The label-filtered issues endpoint includes pull requests.
      const failed = await getAllIssuesWithLabel(repo, "agent:failed", token);
      const waiting = await getAllIssuesWithLabel(repo, "agent:waiting", token);
      const failedIssuesList = failed.filter(item => !item.pull_request);
      const waitingIssuesList = waiting.filter(item => !item.pull_request);
      const allPRsList = await getLabeledPullRequests(repo, [...failed, ...waiting], token);
      const candidates = new Map<number, CandidateStatus>();
      for (const issue of failedIssuesList) candidates.set(issue.number, "failed");
      for (const pr of allPRsList) {
        candidates.set(pr.number, pr.labels.some(label => label.name === "agent:failed") ? "failed" : "waiting");
      }
      const latestTasks = await findLatestTasks(repo, candidates, counts);
      const failedIssues: FailedIssue[] = [];
      for (const issue of failedIssuesList) {
        failedIssues.push({
          number: issue.number,
          title: issue.title,
          labels: issue.labels.map(label => label.name),
          ...failureDetails(latestTasks.get(issue.number)),
          github_url: issue.html_url,
          created_at: issue.created_at,
          last_updated: issue.updated_at,
        });
      }

      const failedPRs: FailedPullRequest[] = [];

      for (const pr of allPRsList) {
        const checkRuns = await getCheckRuns(repo, pr.head.sha, token);

        failedPRs.push({
          number: pr.number,
          title: pr.title,
          labels: pr.labels.map(label => label.name),
          head_sha: pr.head.sha,
          mergeable: pr.mergeable,
          check_runs_summary: {
            total: checkRuns.total,
            failed: checkRuns.failed.length,
            pending: checkRuns.pending,
            passed: checkRuns.passed,
            failed_checks: checkRuns.failed,
          },
          ...failureDetails(latestTasks.get(pr.number)),
          github_url: pr.html_url,
          created_at: pr.created_at,
          last_updated: pr.updated_at,
        });
      }

      // Collect cross-references
      const crossReferences: CrossReference[] = [];

      // From failed issues: blocked by
      for (const issue of failedIssuesList) {
        const blockedBy = parseBlockerReferences(issue.body, owner, name);
        for (const blocker of blockedBy) {
          crossReferences.push({
            type: "blocked_by",
            from: { issue_number: issue.number, repo, is_pr: false },
            to: {
              issue_number: blocker.issue_number,
              repo: `${blocker.repo_owner}/${blocker.repo_name}`,
            },
          });
        }
      }

      // From PRs: fixes
      for (const pr of allPRsList) {
        const fixes = parseFixesReferences(pr.body, owner, name);
        for (const fixed of fixes) {
          crossReferences.push({
            type: "fixes",
            from: { issue_number: pr.number, repo, is_pr: true },
            to: {
              issue_number: fixed.issue_number,
              repo: `${fixed.repo_owner}/${fixed.repo_name}`,
            },
          });
        }
      }

      snapshot.repos[repo] = {
        repo_slug: repo,
        issues: failedIssues,
        pull_requests: failedPRs,
        cross_references: crossReferences,
        summary: {
          total_failed: failedIssues.length,
          total_waiting: waitingIssuesList.length,
        },
      };
      console.log(`Collected ${failedIssues.length} failed issues, ${waitingIssuesList.length} waiting issues, and ${failedPRs.length} labeled PRs for ${repo}`);
    } catch (error) {
      console.error(`Failed to collect data for ${repo}:`, error);
      snapshot.repos[repo] = {
        repo_slug: repo,
        issues: [],
        pull_requests: [],
        cross_references: [],
        summary: { total_failed: 0, total_waiting: 0 },
      };
    }
  }

  return snapshot;
}

async function writeSnapshot(snapshot: FailureSnapshot): Promise<void> {
  const now = new Date();
  const dateStr = now.toISOString().split("T")[0];
  const timeStr = now.toISOString().split("T")[1].split(".")[0].replace(/:/g, "-");
  const timestampedKey = `unblocker/snapshots/${dateStr}-${timeStr}.json`;
  const latestKey = `unblocker/snapshots/latest.json`;

  const snapshotJson = JSON.stringify(snapshot, null, 2);

  try {
    // Write timestamped snapshot
    await s3.send(
      new PutObjectCommand({
        Bucket: ARTIFACTS_BUCKET,
        Key: timestampedKey,
        Body: snapshotJson,
        ContentType: "application/json",
      })
    );
    console.log(`Wrote timestamped snapshot to s3://${ARTIFACTS_BUCKET}/${timestampedKey}`);

    // Write latest snapshot
    await s3.send(
      new PutObjectCommand({
        Bucket: ARTIFACTS_BUCKET,
        Key: latestKey,
        Body: snapshotJson,
        ContentType: "application/json",
      })
    );
    console.log(`Wrote latest snapshot to s3://${ARTIFACTS_BUCKET}/${latestKey}`);
  } catch (error) {
    console.error("Failed to write snapshot to S3:", error);
    throw error;
  }
}

async function publishMetric(snapshotItemCount: number): Promise<void> {
  try {
    await cloudwatch.send(
      new PutMetricDataCommand({
        Namespace: "UnblockerCollector",
        MetricData: [
          {
            MetricName: "SnapshotItems",
            Value: snapshotItemCount,
            Unit: "Count",
            Timestamp: new Date(),
          },
        ],
      })
    );
    console.log(`Published metric UnblockerCollector.SnapshotItems = ${snapshotItemCount}`);
  } catch (error) {
    console.error("Failed to publish CloudWatch metric:", error);
  }
}

export async function handler(): Promise<void> {
  const counts: S3ReadCounts = { listAttempted: 0, listSucceeded: 0, getAttempted: 0, getSucceeded: 0 };
  console.log("Starting unblocker failure-graph collector...");

  try {
    // Get GitHub App credentials
    const appId = await getParameter(GITHUB_APP_ID_PARAM);
    const privateKey = await getParameter(GITHUB_APP_PRIVATE_KEY_PARAM);

    const appConfig: GitHubAppConfig = { appId, privateKey };

    const repos = await getMonitoredRepos();

    if (repos.length === 0) {
      console.warn("No monitored repos configured");
      return;
    }

    console.log(`Collecting data for ${repos.length} repos: ${repos.join(", ")}`);

    // Collect failure data
    const snapshot = await collectFailureData(repos, appConfig, counts);

    // Write snapshot to S3
    await writeSnapshot(snapshot);

    // Calculate total items for metric
    const totalItems = Object.values(snapshot.repos).reduce(
      (sum, data) => sum + data.issues.length + data.pull_requests.length,
      0
    );

    // Publish metric
    await publishMetric(totalItems);

    console.log(`Collector completed. Collected ${totalItems} failed/waiting items.`);
  } catch (error) {
    console.error("Collector failed:", error);
    throw error;
  } finally {
    console.log(JSON.stringify({ event: "collector_s3_reads", ...counts }));
  }
}
