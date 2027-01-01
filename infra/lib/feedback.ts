import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  createArtifactPrefix, createFeedbackExamplePath, createFeedbackIndexPath,
  FeedbackExample, FeedbackExampleIndex, TaskPayload,
} from "./types";

type Origin = Pick<TaskPayload, "task_id" | "task_mode" | "repo_slug"> & { pr_number: number };

async function read<T>(s3: S3Client, Bucket: string, Key: string) {
  try {
    const result = await s3.send(new GetObjectCommand({ Bucket, Key }));
    if (!result.Body || !result.ETag) throw new Error("Incomplete feedback object");
    return { data: JSON.parse(await result.Body.transformToString()) as T, etag: result.ETag };
  } catch (error) {
    if ((error as Error).name === "NoSuchKey") return null;
    throw error;
  }
}

// Publication precedes on_exit. The immutable task payload already exists even
// when a close webhook races the worker's final metadata write.
export async function lookupFeedbackTask(
  s3: S3Client, bucket: string, repo: string, pr: number, originBucket: string = bucket,
): Promise<TaskPayload | null> {
  const origin = (await read<Origin>(s3, originBucket, `feedback-origins/${repo}/${pr}.json`))?.data;
  if (!origin || origin.repo_slug !== repo || origin.pr_number !== pr ||
      !/^[a-zA-Z0-9_-]+$/.test(origin.task_id) ||
      !["issue", "pull_request"].includes(origin.task_mode)) return null;
  const key = `${createArtifactPrefix(repo, origin.task_id)}/payload.json`;
  const task = (await read<TaskPayload>(s3, bucket, key))?.data;
  if (!task || task.repo_slug !== repo || task.task_id !== origin.task_id ||
      task.task_mode !== origin.task_mode ||
      (task.task_mode === "pull_request" && task.issue_metadata.number !== pr)) return null;
  return task;
}

// One index entry per PR. A subsequent merge supersedes an earlier close.
// Conditional writes preserve unrelated PRs completing at the same time.
export async function saveFeedback(
  s3: S3Client, Bucket: string, task: TaskPayload, pr: number,
  outcome: FeedbackExample["outcome"], closedAt: string, diff?: string,
): Promise<boolean> {
  const { task_mode, task_id, repo_slug, created_at } = task;
  if (task_mode !== "issue" && task_mode !== "pull_request") return false;
  const outcome_at = new Date(closedAt).toISOString();
  const example_id = `pr_${pr}`;
  const object_key = createFeedbackExamplePath(repo_slug, outcome, example_id, outcome_at);
  const indexKey = createFeedbackIndexPath(repo_slug, task_mode);
  const example: FeedbackExample = {
    example_id, repo_slug, task_type: task_mode, outcome, task_id,
    task_payload: task, pr_diff: diff, created_at, outcome_at,
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await read<FeedbackExampleIndex>(s3, Bucket, indexKey);
    const entries = existing?.data.examples ?? [];
    const previous = entries.find(e => e.example_id === example_id);
    if (previous && (previous.outcome === "merged" ||
        (previous.outcome === outcome && previous.outcome_at >= outcome_at))) return false;
    const examples = entries.filter(e => e.example_id !== example_id);
    examples.push({
      example_id, object_key, outcome, created_at, outcome_at, pr_number: pr,
      issue_number: task_mode === "issue" ? task.issue_metadata.number : undefined,
    });
    examples.sort((a, b) => a.outcome_at.localeCompare(b.outcome_at));
    const index: FeedbackExampleIndex = {
      repo_slug, task_type: task_mode, examples: examples.slice(-100),
      updated_at: new Date().toISOString(),
    };
    const base = { Bucket, ContentType: "application/json" };
    await s3.send(new PutObjectCommand({ ...base, Key: object_key, Body: JSON.stringify(example) }));
    try {
      await s3.send(new PutObjectCommand({
        ...base, Key: indexKey, Body: JSON.stringify(index),
        ...(existing ? { IfMatch: existing.etag } : { IfNoneMatch: "*" }),
      }));
      return true;
    } catch (error) {
      if (!["PreconditionFailed", "ConditionalRequestConflict"].includes((error as Error).name)) {
        throw error;
      }
    }
  }
  throw new Error("Concurrent updates prevented feedback indexing");
}
