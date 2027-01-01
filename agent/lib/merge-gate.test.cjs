'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { evaluateMergeGate, checklist, linkedIssues, originRecord } = require('./merge-gate.cjs');
const head = 'a'.repeat(40), base = 'b'.repeat(40), tree = 'c'.repeat(40), dir = 'd'.repeat(40), nextBase = 'e'.repeat(40);
const repo = 'owner/repo', prNumber = 37;
const digest = value => createHash('sha256').update(value).digest('hex');
const jsonHash = value => digest(JSON.stringify(value));
const policy = { version: 1, mode: 'receipt-required', context: 'RATi Acceptance', app_id: 6789 };
const issue = { number: 12, title: 'Source issue', body: '## Acceptance\n- [ ] preserves saved games' };
const body = 'Fixes #12';
const task = { repo_slug: repo, task_id: 'task_fixture', task_mode: 'issue', issue_metadata: issue };
const origin = originRecord(task, prNumber);
const input = { repo, prNumber, expectedHead: head, issueNumber: 12, publisherAppId: 3456, origin, enforcedRepos: [repo], publicationLane: 'broker' };
const legacyOrigin = originRecord({ ...task, issue_metadata: { ...issue, body: 'No explicit checklist' } }, prNumber);
const green = { name: 'CI', status: 'completed', conclusion: 'success', head_sha: head, app: { id: 15368 } };

function fixture(overrides = {}) {
  const config = { policy, protected: true, issue, body, base, receipt: {}, runs: [green], ...overrides };
  const bytes = Buffer.from(JSON.stringify(config.policy));
  const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  const rules = config.rules ?? [{ type: 'required_status_checks', ruleset_id: 1, parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: 'RATi Acceptance', integration_id: policy.app_id }] } }];
  const record = { schema: 'rati.software.acceptance.v1', repo, pr: prNumber, head, base: config.base, baseRef: 'main', policyDigest: digest(bytes), sourceDigest: jsonHash({ origin, sources: [{ number: prNumber, title: 'PR candidate', body: config.body }, { number: 12, title: config.issue.title, body: config.issue.body }] }), criteriaDigest: jsonHash(checklist(config.issue.body).map(text => ({ source: 12, text }))), outcome: 'pass', ...config.receipt };
  const acceptance = { name: policy.context, status: 'completed', conclusion: 'success', head_sha: head, app: { id: policy.app_id }, output: { summary: JSON.stringify(record) }, ...config.check };
  const calls = [];
  const read = async path => {
    calls.push(path);
    if (config.fail?.(path, calls)) throw new Error('forbidden');
    if (path.endsWith(`/pulls/${prNumber}`)) {
      return { number: prNumber, state: 'open', draft: false, title: 'PR candidate', body: config.body, labels: [], head: { sha: head }, base: { sha: config.base, ref: 'main', repo: { full_name: repo } }, ...config.pull };
    }
    if (path.endsWith('/branches/main')) return { protected: config.protected, commit: { sha: config.changeBase && calls.filter(x => x.endsWith('/branches/main')).length === 2 ? nextBase : config.base } };
    if (path.includes('/git/commits/')) return { sha: config.base, tree: { sha: tree } };
    if (path.endsWith(`/git/trees/${tree}`)) return { truncated: false, tree: [{ path: '.github', type: 'tree', sha: dir }] };
    if (path.endsWith(`/git/trees/${dir}`)) return { truncated: false, tree: config.policy ? [{ path: 'rati-workflow.json', type: 'blob', mode: '100644', sha: blob }] : [] };
    if (path.endsWith(`/git/blobs/${blob}`)) return { sha: blob, encoding: 'base64', content: bytes.toString('base64'), size: bytes.length };
    if (path.endsWith('/issues/12')) return config.changeIssue && calls.filter(x => x.endsWith('/issues/12')).length === 2 ? { ...config.issue, body: '- [ ] changed source' } : config.issue;
    if (path.includes('/rules/branches/main?')) return config.changeRules && calls.filter(x => x.includes('/rules/branches/main?')).length === 2 ? [] : rules;
    if (path.includes('/rulesets/1?')) return { id: 1, enforcement: 'active', bypass_actors: config.bypass ? [{ actor_id: 3456 }] : [] };
    if (path.includes('/check-runs?')) {
      const check_runs = [...config.runs, ...(config.noReceipt ? [] : [acceptance])];
      return { total_count: check_runs.length, check_runs };
    }
    if (path.includes('/status?')) return { total_count: 0, statuses: [] };
    throw new Error(`Unexpected path ${path}`);
  };
  return { read, calls };
}

test('a separately issued exact receipt verifies but direct publication cannot atomically bind base/source', async () => {
  const { read, calls } = fixture();
  const result = await evaluateMergeGate(input, read);
  assert.equal(result.allowed, false, result.reason);
  assert.equal(result.receiptVerified, true, result.reason);
  assert.equal(result.head, head);
  assert.equal(result.base, base);
  assert.equal(calls.filter(path => path.endsWith('/issues/12')).length, 2);
});

test('the worker can veto but cannot approve or supply the policy', async () => {
  for (const overrides of [{ noReceipt: true }, { policy: null, protected: false, noReceipt: true }]) {
    const result = await evaluateMergeGate({ ...input, workerReport: true }, fixture(overrides).read);
    assert.equal(result.allowed, false);
  }
  assert.equal((await evaluateMergeGate({ ...input, workerReport: false }, fixture().read)).allowed, false);
});

test('configured receipt mode without any checkboxes still requires acceptance', async () => {
  const result = await evaluateMergeGate(input, fixture({ issue: { ...issue, body: 'plain prose' }, noReceipt: true }).read);
  assert.equal(result.allowed, false);
});

for (const overrides of [
  { noReceipt: true }, { check: { output: { summary: 'not json' } } }, { check: { app: { id: 123 } } },
  { receipt: { outcome: 'unknown' } }, { receipt: { base: nextBase } }, { receipt: { head: nextBase } },
  { receipt: { sourceDigest: 'bad' } }, { receipt: { criteriaDigest: 'bad' } }, { receipt: { policyDigest: 'bad' } },
  { receipt: { baseRef: 'dev' } }, { receipt: { pr: 38 } }, { receipt: { repo: 'other/repo' } },
  { rules: [] }, { protected: false }, { bypass: true }, { changeBase: true }, { changeIssue: true }, { changeRules: true },
  { pull: { draft: true } }, { pull: { labels: [{ name: 'pause-agent' }] } }, { runs: [{ ...green, conclusion: 'failure' }] },
  { fail: path => path.includes('/git/trees/') }, { fail: path => path.includes('/rulesets/') },
]) {
  test(`blocks ${JSON.stringify(overrides, (_, value) => typeof value === 'function' ? 'unreadable' : value)}`, async () => {
    const result = await evaluateMergeGate(input, fixture(overrides).read);
    assert.equal(result.allowed, false, result.reason);
    assert.equal(result.receiptVerified, undefined, result.reason);
  });
}

test('same or unknown publisher App cannot act as independent evaluator', async () => {
  for (const publisherAppId of [policy.app_id, undefined, NaN]) {
    assert.equal((await evaluateMergeGate({ ...input, publisherAppId }, fixture().read)).allowed, false);
  }
});

test('legacy CI compatibility only if no explicit acceptance obligation', async () => {
  const overrides = { policy: { version: 1, mode: 'legacy-ci' }, protected: false, noReceipt: true, issue: { ...issue, body: 'No explicit checklist' } };
  const legacy = { ...input, origin: legacyOrigin };
  assert.equal((await evaluateMergeGate(legacy, fixture(overrides).read)).allowed, true);
  assert.equal((await evaluateMergeGate(legacy, fixture({ ...overrides, issue }).read)).allowed, false);
  assert.equal((await evaluateMergeGate(legacy, fixture({ ...overrides, runs: [] }).read)).allowed, false);
  assert.equal((await evaluateMergeGate(legacy, fixture({ ...overrides, policy: null }).read)).allowed, false);
  assert.equal((await evaluateMergeGate({ ...legacy, origin: undefined }, fixture(overrides).read)).allowed, false);
});

test('linked source cannot be removed by checking a box or omitting issue metadata', async () => {
  assert.deepEqual(checklist('- [x] done\n- [ ] not done'), ['done', 'not done']);
  assert.deepEqual(linkedIssues('Fixes #1, #2 and #3'), [1,2,3]);
  assert.throws(() => linkedIssues('Fixes other/repo#9'));
  // Even when the current PR closing reference and current source checklist are
  // removed, the origin retains the original issue association and obligation.
  const result = await evaluateMergeGate({ ...input, issueNumber: undefined }, fixture({ body: '', issue: { ...issue, body: 'stripped checklist' }, policy: { version: 1, mode: 'legacy-ci' }, protected: false }).read);
  assert.equal(result.allowed, false);
  assert.match(result.reason, /Source changed|Independent acceptance/);
  assert.equal((await evaluateMergeGate({ ...input, origin: { repo_slug: repo, pr_number: prNumber, task_id: 'old', task_mode: 'issue' } }, fixture().read)).allowed, false);
});


test('unenrolled target remains explicit legacy CI without pretending workflow governance', async () => {
  const result = await evaluateMergeGate({ ...input, origin: undefined, enforcedRepos: [] }, fixture({ policy: null, protected: false, noReceipt: true }).read);
  assert.equal(result.allowed, true, result.reason);
  assert.equal(result.governed, false);
  assert.match(result.reason, /not enrolled/);
});


test('source edit without checkboxes invalidates legacy dispatch', async () => {
  const result = await evaluateMergeGate({ ...input, origin: legacyOrigin }, fixture({ policy: { version: 1, mode: 'legacy-ci' }, protected: false, noReceipt: true, issue: { ...issue, body: 'Different plain prose' } }).read);
  assert.equal(result.allowed, false);
  assert.match(result.reason, /Source changed since authenticated dispatch/);
});

test('null source body normalizes and linked PR tasks retain a conservative receipt obligation', () => {
  assert.equal(originRecord({ ...task, issue_metadata: { ...issue, body: null } }, prNumber).source_body_digest, digest(''));
  assert.equal(originRecord({ ...task, task_mode: 'pull_request', issue_metadata: { number: prNumber, title: 'PR title', body: 'Fixes #12' } }, prNumber).source_has_checklist, true);
});


test('title-only source changes and alternate maintenance lane cannot bypass a governed legacy gate', async () => {
  const legacy = { ...input, origin: legacyOrigin };
  const config = { policy: { version: 1, mode: 'legacy-ci' }, protected: false, noReceipt: true, issue: { ...issue, body: 'No explicit checklist' } };
  const titleChange = await evaluateMergeGate(legacy, fixture({ ...config, issue: { ...config.issue, title: 'Different title' } }).read);
  assert.equal(titleChange.allowed, false);
  assert.match(titleChange.reason, /Source changed/);
  const maintenance = await evaluateMergeGate({ ...legacy, publicationLane: 'maintenance' }, fixture(config).read);
  assert.equal(maintenance.allowed, false);
  assert.match(maintenance.reason, /active broker lane/);
});
