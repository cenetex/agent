import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { lookupFeedbackTask, saveFeedback } from '../lib/feedback';
import { TaskPayload } from '../lib/types';

const task: TaskPayload = {
  repo_slug: 'owner/repo', task_id: 'task_12', task_mode: 'issue', requested_ref: 'main',
  resolved_commit_sha: 'a'.repeat(40), created_at: '2026-12-31T23:59:00Z',
  issue_metadata: { number: 12, title: 'Issue twelve', body: 'example', author: 'owner', labels: [] },
};
const shell = resolve(__dirname, '../../agent/lib/feedback.sh');

it.each(['merged', 'closed'] as const)('uses the original issue and exact key after %s', async outcome => {
  const objects = new Map<string, string>();
  for (let i=0; i < 1100; i++) objects.set('tasks/owner/repo/' + i + '/metadata.json', '{}');
  const origin = execFileSync('bash', ['-ec', `
    source "$1"
    exec 3>&1
    aws() { while [ "$1" != "--body" ]; do shift; done; cat "$2" >&3; }
    ARTIFACTS_BUCKET=test TASK_ID=task_12 TASK_MODE=issue REPO_SLUG=owner/repo \
      PR_URL=https://github.com/owner/repo/pull/37 record_feedback_origin
  `, '_', shell], { encoding: 'utf8' });
  objects.set('feedback-origins/owner/repo/37.json', origin);
  objects.set('tasks/owner/repo/task_12/payload.json', JSON.stringify(task));
  const s3 = { send: async (cmd: GetObjectCommand | PutObjectCommand) => {
    const key = cmd.input.Key!;
    if (cmd instanceof GetObjectCommand) {
      if (!objects.has(key)) throw Object.assign(new Error(), { name: 'NoSuchKey' });
      return { ETag: 'etag', Body: { transformToString: async () => objects.get(key) } };
    }
    expect(cmd).toBeInstanceOf(PutObjectCommand);
    objects.set(key, String(cmd.input.Body));
    return {};
  }} as unknown as S3Client;
  expect(await lookupFeedbackTask(s3, 'bucket', 'other/repo', 37)).toBeNull();
  const found = await lookupFeedbackTask(s3, 'bucket', 'owner/repo', 37);
  expect(found).toEqual(task); // No terminal metadata yet.
  const save = () => saveFeedback(s3, 'bucket', found!, 37, outcome, '2027-01-01T00:01:00Z');
  expect(await save()).toBe(true);
  expect(await save()).toBe(false);
  const index = objects.get('feedback-examples/owner/repo/issue/index.json')!;
  const entries = JSON.parse(index).examples;
  expect(entries).toHaveLength(1);
  const key = entries[0].object_key;
  expect(key).toBe(`feedback-examples/owner/repo/${outcome}/2027-01-01/pr_37.json`);
  const loaded = execFileSync('bash', ['-ec', `
    source "$1"
    aws() {
      case "$3" in
        */issue/index.json) echo "$INDEX" ;;
        "s3://bucket/$KEY") echo "$OBJECT" ;;
        -) jq -ec 'select(.selected == 1 and .loaded == 1)' >&2 ;;
        *) return 1 ;;
      esac
    }
    ARTIFACTS_BUCKET=bucket ARTIFACT_PREFIX=tasks/owner/repo/new format_feedback_section owner/repo issue
  `, '_', shell], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, INDEX: index.replaceAll('2027-01-01T', new Date().toISOString().slice(0,11)),
           KEY: key, OBJECT: objects.get(key) },
  });
  expect(loaded.match(/Issue twelve/g)).toHaveLength(1);
});
