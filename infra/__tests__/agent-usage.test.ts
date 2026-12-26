import { spawnSync } from 'child_process';
import { resolve } from 'path';

function run(events: unknown[], worker = 0, upload = 0) {
  const script = `
    set -eu -o pipefail
    source agent/lib/common.sh
    ARTIFACTS_BUCKET=bucket ARTIFACT_PREFIX=tasks/owner/repo/task_key
    timeout() {
      [[ "$*" == *"s3://bucket/tasks/owner/repo/task_key/usage-task-2.json"* ]] || exit 88
      cat
      return ${upload}
    }
    { (cat; exit ${worker}) | capture_codex_usage task-2; } | cat
  `;
  return spawnSync('bash', ['-c', script], {
    cwd: resolve(__dirname, '../..'),
    encoding: 'utf8',
    input: events.map(event => JSON.stringify(event)).join('\n') + '\n'
  });
}

describe('private task usage', () => {
  it('exports only one numeric record, ignoring tool output and nested usage', () => {
    const usage = { input_tokens: 120, cached_input_tokens: 100, output_tokens: 17, reasoning_output_tokens: 6 };
    const event = { type: 'turn.completed', usage };
    const result = run([
      { type: 'item.completed', item: { type: 'agent_message', text: 'private' } },
      { type: 'item.completed', item: { type: 'command_execution', exit_code: 0, aggregated_output: JSON.stringify(event) } },
      event, event
    ]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      version: 1, start: expect.any(Number), end: expect.any(Number), input: 120, cached: 100, output: 17
    });
    expect(result.stderr).not.toContain('private');
  });

  it('reports missing counters without inventing usage and keeps the executor failure', () => {
    const result = run([
      { type: 'turn.completed', usage: { input_tokens: 2, cached_input_tokens: 5, output_tokens: 1 } },
      { type: 'turn.failed', error: { message: 'HTTP 402 Payment Required' } }
    ], 124);
    expect(result.status).toBe(124);
    expect(result.stderr).toContain('Payment Required');
    expect(JSON.parse(result.stdout)).toEqual({version: 1, start: expect.any(Number), end: expect.any(Number)});
  });

  it('retains a successful executor result when telemetry upload fails', () => {
    const result = run([], 0, 1);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('Could not store');
  });
});
