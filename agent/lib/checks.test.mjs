import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from './checks.mjs';

const sha = 'a'.repeat(40);
const run = (name, conclusion) => ({ head_sha: sha, name, status: 'completed', conclusion });

function check(pages, { head = sha, required = ['CI'], statuses = [], repo = 'owner/repo' } = {}) {
  const get = (path, paged) => {
    if (path.endsWith('/pulls/37')) return { head: { sha: head }, base: { ref: 'main' } };
    if (path.endsWith('/branches/main')) {
      return { protected: true, protection: { required_status_checks: { contexts: required } } };
    }
    assert.equal(paged, true);
    if (path.includes('/rules/')) return [[]];
    if (path.includes('/status?')) return [{ statuses, total_count: statuses.length }];
    assert.ok(path.includes('/check-runs?'));
    return pages.map(check_runs => ({ check_runs, total_count: pages.flat().length }));
  };
  return evaluate(repo, 37, sha, get).state;
}
for (const result of ['failure', 'cancelled', 'timed_out', 'action_required', 'skipped', 'neutral', null]) {
  test('required ' + result + ' blocks merge', () => {
    assert.equal(check([[run('CI', result)]]), 'failure');
  });
}
test('missing, stale and incomplete checks never pass', () => {
  const green = run('CI', 'success');
  assert.equal(check([[green]]), 'success');
  assert.equal(check([[green]], { required: ['missing'] }), 'pending');
  assert.equal(check([[green]], { head: 'b'.repeat(40) }), 'unknown');
  assert.equal(check([[{ ...green, head_sha: 'b'.repeat(40) }]]), 'unknown');
  assert.equal(check([[{ ...green, status: 'queued' }]]), 'pending');
  assert.equal(check([[green], [run('test', 'failure')]]), 'failure');
  assert.equal(check([[green]], { statuses: [{ context: 'legacy', state: 'error' }] }), 'failure');
});
test('advisory failures are scoped and required checks always win', () => {
  const name = 'Lockfile composes with main';
  const runs = [[run('CI', 'success'), run(name, 'failure')]];
  const repo = 'cenetex/swarm';
  assert.equal(check(runs), 'failure');
  assert.equal(check(runs, { repo }), 'success');
  assert.equal(check(runs, { repo, required: [name] }), 'failure');
});
