import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { isGovernedRepo } from "../../agent/lib/merge-gate.cjs";

// Only the write-once origin object is needed for merge authorization. Never
// reconstruct it from a mutable PR body or read the full private task payload.
export async function readMergeOrigin(s3: S3Client, bucket: string, repo: string, pr: number): Promise<unknown> {
  if (!bucket || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isSafeInteger(pr) || pr <= 0) return null;
  try {
    if (!isGovernedRepo(repo)) return null;
    const result = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: `feedback-origins/${repo}/${pr}.json` }));
    if (!result.Body) return null;
    const raw = await result.Body.transformToString();
    if (raw.length > 65536) return null;
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}
