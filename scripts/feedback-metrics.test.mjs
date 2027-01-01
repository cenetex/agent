import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { summarize } from './feedback-metrics.mjs';

test('group by initial exposure, count attempted tokens once, omit canaries and unknowns', t => {
  const dir = mkdtempSync(join(tmpdir(), 'issue-counters-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function record(n, task, loaded, ...usage) {
    const name = join(dir, String(n));
    mkdirSync(name);
    const save = (file, data) => writeFileSync(join(name, file + '.json'), JSON.stringify(data));
    save('feedback-result', { attempts: usage.length, created: String(n), model: 'model',
      head: 'head', ci: 'success', ...task });
    save('feedback-usage', { selected: 1, loaded });
    usage.forEach((input, i) => save('usage-task-' + (i + 1), { input, cached: 1, output: 2 }));
  }
  record(1, { issue: 12, pr: 37, ci: 'failure' }, 1, 10);
  record(2, { issue: 12, pr: 37 }, 0, 11, 12);
  record(3, { issue: null, pr: 37 }, 0, 13);
  record(4, { issue: 13, canary: true }, 0, 3);
  record(5, { issue: 14, pr: 38, ci: 'pending' }, 0, null);
  const [used, control] = summarize(dir, { examples: [12, 14].map(issue_number => ({
    issue_number, outcome: 'merged', outcome_at: '6', pr_number: issue_number === 12 ? 37 : 38,
  })) });
  assert.equal(used.cohort, 'with');
  assert.equal(used.tokensPerMergedIssue, 54);
  assert.equal(used.firstPassRate, 0);
  assert.equal(control.issues, 1);
  assert.equal(control.firstPassRate, null);
  assert.equal(control.merged, 1);
  assert.equal(control.tokensPerMergedIssue, null);
});
