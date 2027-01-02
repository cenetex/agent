'use strict';
const { createHash } = require('node:crypto');

const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const jsonHash = value => hash(JSON.stringify(value));
const deny = reason => ({ allowed: false, reason });
const POLICY_PATH = '.github/rati-workflow.json';
function enrollment(repos = []) {
  if (!Array.isArray(repos) || repos.some(repo => typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo))) throw new Error('Invalid trusted workflow enrollment');
  return new Set(repos.map(repo => repo.toLowerCase()));
}
function configuredRepos() { return (process.env.RATI_WORKFLOW_ENFORCED_REPOS ?? '').split(',').map(value => value.trim()).filter(Boolean); }
function isGovernedRepo(repo) { return enrollment(configuredRepos()).has(repo.toLowerCase()); }

// The publisher, not the worker, reads all authority from GitHub. Never treat
// /tmp/criteria-check.json (a worker-authored self-report) as acceptance.
function checklist(body) {
  return (body ?? '').split(/\r?\n/).flatMap(line => {
    const match = /^\s*(?:[-*+]|\d+\.)\s+\[[ xX]\]\s+(.+?)\s*$/.exec(line);
    return match ? [match[1]] : [];
  });
}

function linkedIssues(body) {
  // Include closing keywords, exactly as broker-created PRs use. Do not
  // silently ignore cross-repository closing references; those need manual
  // reconciliation rather than an unsupported scope assumption.
  const matches = [...(body ?? '').matchAll(/\b(?:fix(?:es|ed)?|clos(?:e[sd]?)|resolv(?:e[sd]?))\s+(?:#(\d+)|([^\s]+))/gi)];
  if (matches.some(match => !match[1] && /#\d+|\/issues\/\d+/.test(match[2]))) throw new Error('Cross-repository or noncanonical closing reference needs manual reconciliation');
  const numbers = matches.flatMap(match => match[1] ? [Number(match[1])] : []);
  // Also capture follow-on local numbers from a closing list (e.g. fixes #1, #2).
  for (const match of (body ?? '').matchAll(/\b(?:fix(?:es|ed)?|clos(?:e[sd]?)|resolv(?:e[sd]?))\s+#\d+((?:\s*(?:,|and)\s+#\d+)+)/gi)) {
    for (const item of match[1].matchAll(/#(\d+)/g)) numbers.push(Number(item[1]));
  }
  return [...new Set(numbers)];
}

async function paged(read, path, field) {
  const all = [];
  let count;
  for (let page = 1; page <= 100; page++) {
    const data = await read(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const values = field ? data[field] : data;
    if (!Array.isArray(values)) throw new Error('Incomplete GitHub result');
    if (field) {
      if (!Number.isSafeInteger(data.total_count) || data.total_count < 0 || (count !== undefined && count !== data.total_count)) throw new Error('Inconsistent GitHub page count');
      count = data.total_count;
    }
    all.push(...values);
    if (values.length < 100 || (field && all.length === count)) {
      if (field && all.length !== count) throw new Error('Incomplete check results');
      return all;
    }
  }
  throw new Error('GitHub results exceed pagination bound');
}

// Resolve policy at the immutable base commit. A missing policy is distinct
// from failure to read the repository; 404 alone is not an absence proof.
async function readPolicy(read, root, base) {
  const commit = await read(`${root}/git/commits/${base}`);
  if (!sha(commit.tree?.sha) || commit.sha !== base) throw new Error('Base commit unavailable');
  const tree = await read(`${root}/git/trees/${commit.tree.sha}`);
  if (tree.truncated !== false || !Array.isArray(tree.tree)) throw new Error('Incomplete base tree');
  const dir = tree.tree.find(entry => entry.path === '.github');
  if (!dir) return { policy: null, digest: null };
  if (dir.type !== 'tree' || !sha(dir.sha)) throw new Error('Invalid .github tree');
  const github = await read(`${root}/git/trees/${dir.sha}`);
  if (github.truncated !== false || !Array.isArray(github.tree)) throw new Error('Incomplete policy tree');
  const entry = github.tree.find(item => item.path === 'rati-workflow.json');
  if (!entry) return { policy: null, digest: null };
  if (entry.type !== 'blob' || entry.mode !== '100644' || !sha(entry.sha)) throw new Error('Invalid workflow policy file');
  const blob = await read(`${root}/git/blobs/${entry.sha}`);
  if (blob.sha !== entry.sha || blob.encoding !== 'base64' || typeof blob.content !== 'string') throw new Error('Unreadable workflow policy');
  const bytes = Buffer.from(blob.content, 'base64');
  if (bytes.length > 8192 || bytes.length !== blob.size) throw new Error('Invalid workflow policy size');
  const actualSha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  if (actualSha !== entry.sha) throw new Error('Invalid workflow policy bytes');
  const policy = JSON.parse(bytes.toString('utf8'));
  if (!policy || policy.version !== 1 || !['legacy-ci', 'receipt-required'].includes(policy.mode)) throw new Error('Unsupported workflow policy');
  if (policy.mode === 'receipt-required') {
    if (typeof policy.context !== 'string' || !policy.context.trim() || !Number.isSafeInteger(policy.app_id) || policy.app_id <= 0 || policy.app_id === 15368) throw new Error('Policy requires a dedicated independent GitHub App check (not generic GitHub Actions)');
  }
  return { policy, digest: hash(bytes) };
}

function requiredChecks(branch, rules, repo) {
  const required = [];
  const classic = branch.protection?.required_status_checks;
  for (const context of classic?.contexts ?? []) required.push({ context });
  for (const check of classic?.checks ?? []) required.push(check);
  for (const rule of rules) {
    if (rule.type === 'required_status_checks') {
      if (!Array.isArray(rule.parameters?.required_status_checks)) throw new Error('Unreadable required checks policy');
      for (const check of rule.parameters.required_status_checks) required.push({ context: check.context, app_id: check.integration_id });
    }
  }
  const swarm = ['cenetex/swarm', 'atimics/swarm'].includes(repo.toLowerCase());
  if (swarm) required.push({ context: 'CI' });
  return { required, swarm };
}

function greenChecks(runs, statuses, required, swarm, head) {
  if (runs.some(run => run.head_sha !== head)) return false;
  const checks = [
    ...runs.map(run => ({ name: run.name, app: run.app?.id, done: run.status === 'completed', result: run.conclusion })),
    ...statuses.map(status => ({ name: status.context, app: null, done: status.state !== 'pending', result: status.state })),
  ];
  if (required.some(({ context, app_id }) => !checks.some(check => check.name === context && (!(app_id > 0) || check.app === app_id) && check.done && check.result === 'success'))) return false;
  let passed = false;
  for (const check of checks) {
    const mandatory = required.some(rule => rule.context === check.name);
    if (!mandatory && swarm && check.name === 'Lockfile composes with main') continue;
    if (!check.done) return false;
    if (check.result === 'success') passed = true;
    else if (mandatory || !['skipped', 'neutral'].includes(check.result)) return false;
  }
  return passed;
}

// A strict active ruleset is necessary for base-sensitive acceptance. The
// merge API binds only head SHA, not base SHA or ruleset identity. Without
// server-side up-to-date enforcement, a client-side recheck is not sufficient.
// Refuse bypassable or unreadable rulesets; no admin change is attempted.
async function strictReceiptRule(read, root, rules, policy) {
  for (const rule of rules) {
    if (rule.type !== 'required_status_checks' || rule.parameters?.strict_required_status_checks_policy !== true) continue;
    if (!rule.parameters.required_status_checks?.some(check => check.context === policy.context && check.integration_id === policy.app_id)) continue;
    if (!Number.isSafeInteger(rule.ruleset_id)) continue;
    const ruleset = await read(`${root}/rulesets/${rule.ruleset_id}?includes_parents=true`);
    if (ruleset.id === rule.ruleset_id && ruleset.enforcement === 'active' && Array.isArray(ruleset.bypass_actors) && ruleset.bypass_actors.length === 0) return true;
  }
  return false;
}

function originRecord(task, prNumber) {
  if (!task || !/^[\w.-]+\/[\w.-]+$/.test(task.repo_slug) || !/^[a-zA-Z0-9_-]+$/.test(task.task_id) || !['issue', 'pull_request'].includes(task.task_mode) || !Number.isSafeInteger(prNumber) || prNumber <= 0 || !Number.isSafeInteger(task.issue_metadata?.number) || typeof task.issue_metadata?.title !== 'string' || !(task.issue_metadata?.body === null || typeof task.issue_metadata?.body === 'string')) throw new Error('Invalid broker task origin');
  const source = { ...task.issue_metadata, body: task.issue_metadata.body ?? '' };
  if (task.task_mode === 'pull_request' && source.number !== prNumber) throw new Error('PR task origin mismatch');
  return {
    repo_slug: task.repo_slug, task_id: task.task_id, task_mode: task.task_mode, pr_number: prNumber,
    source_version: 1, source_number: source.number,
    source_issue_numbers: task.task_mode === 'issue' ? [source.number] : linkedIssues(source.body),
    source_has_checklist: checklist(source.body).length > 0 || (task.task_mode === 'pull_request' && linkedIssues(source.body).length > 0),
    source_body_digest: hash(source.body), source_title_digest: hash(source.title),
  };
}

async function evaluateMergeGate(input, read) {
  try {
    const { repo, prNumber, expectedHead, issueNumber, workerReport, publisherAppId, origin, publicationLane } = input;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isSafeInteger(prNumber) || prNumber <= 0 || !sha(expectedHead)) return deny('Missing exact tested PR head');
    const governed = enrollment(input.enforcedRepos).has(repo.toLowerCase());
    if (governed && (!origin || origin.repo_slug !== repo || origin.pr_number !== prNumber || !/^[a-zA-Z0-9_-]+$/.test(origin.task_id ?? '') || origin.source_version !== 1 || !['issue','pull_request'].includes(origin.task_mode) || !Number.isSafeInteger(origin.source_number) || origin.source_number <= 0 || !Array.isArray(origin.source_issue_numbers) || origin.source_issue_numbers.length > 100 || origin.source_issue_numbers.some(number => !Number.isSafeInteger(number) || number <= 0) || typeof origin.source_has_checklist !== 'boolean' || (!/^[a-f0-9]{64}$/.test(origin.source_body_digest ?? '') || !/^[a-f0-9]{64}$/.test(origin.source_title_digest ?? '')) || (origin.task_mode === 'issue' && !origin.source_issue_numbers.includes(origin.source_number)) || (origin.task_mode === 'pull_request' && origin.source_number !== prNumber))) return deny('Authenticated immutable task origin unavailable; leave PR open for manual review');
    if (governed && issueNumber !== undefined && issueNumber !== null && !origin.source_issue_numbers.includes(issueNumber)) return deny('Task source does not match immutable origin');
    const root = `/repos/${repo}`;
    const pull = await read(`${root}/pulls/${prNumber}`);
    if (pull.number !== prNumber || pull.state !== 'open' || pull.draft !== false || pull.head?.sha !== expectedHead || !sha(pull.base?.sha) || typeof pull.base?.ref !== 'string' || pull.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) return deny('PR head, base, or eligibility changed');
    if (governed && origin.task_mode === 'pull_request' && (pull.user?.login === 'github-agent[bot]' || /^agent\/issue-/.test(pull.head?.ref ?? ''))) return deny('Broker-created PR has no immutable originating issue association');
    if (!Array.isArray(pull.labels) || pull.labels.some(label => ['pause-agent','status:blocked'].includes(label.name))) return deny('PR is blocked or paused');
    const baseRef = pull.base.ref;
    const base = pull.base.sha;
    const branch = await read(`${root}/branches/${encodeURIComponent(baseRef)}`);
    if (branch.commit?.sha !== base || typeof branch.protected !== 'boolean') return deny('Base branch changed or status unavailable; refresh integration');
    let policy = null, policyDigest = null, sources = [], sourceDigest, criteriaDigest, requiresReceipt = false;
    if (workerReport === false) return deny('Worker reported unmet or malformed acceptance criteria; revise before publishing');
    if (governed) {
      ({ policy, digest: policyDigest } = await readPolicy(read, root, base));
      if (!policy) return deny(`Enrolled repository has no workflow publication policy at the reviewed base; configure ${POLICY_PATH} or leave PR open for manual review`);
      const ids = new Set([...origin.source_issue_numbers, ...linkedIssues(pull.body)]);
      if (typeof pull.title !== 'string') return deny('PR source title unavailable');
      sources = [{ number: prNumber, title: pull.title, body: pull.body ?? '' }];
      for (const number of [...ids].sort((a,b) => a-b)) {
        if (!Number.isSafeInteger(number) || number <= 0 || number === prNumber) return deny('Invalid linked source issue');
        const issue = await read(`${root}/issues/${number}`);
        if (issue.number !== number || issue.pull_request || typeof issue.title !== 'string' || !('body' in issue)) return deny('Linked source issue cannot be verified');
        sources.push({ number, title: issue.title, body: issue.body ?? '' });
      }
      const original = sources.find(source => source.number === origin.source_number);
      if (!original || hash(original.body) !== origin.source_body_digest || hash(original.title) !== origin.source_title_digest) return deny('Source changed since authenticated dispatch; preserve origin and obtain fresh reviewed integration');
      const criteria = sources.flatMap(source => checklist(source.body).map(text => ({ source: source.number, text })));
      sourceDigest = jsonHash({ origin, sources });
      criteriaDigest = jsonHash(criteria);
      requiresReceipt = origin.source_has_checklist || criteria.length > 0 || policy.mode === 'receipt-required';
      if (requiresReceipt && policy.mode !== 'receipt-required') return deny(`Independent acceptance receipt required; configure ${POLICY_PATH} on the destination branch or leave open for review`);
      if (requiresReceipt && (!Number.isSafeInteger(publisherAppId) || publisherAppId <= 0 || publisherAppId === policy.app_id)) return deny('Cannot verify reviewer App is independent of the publisher App');
    }
    const rules = branch.protected ? await paged(read, `${root}/rules/branches/${encodeURIComponent(baseRef)}`) : [];
    const { required, swarm } = requiredChecks(branch, rules, repo);
    const runs = await paged(read, `${root}/commits/${expectedHead}/check-runs?filter=latest`, 'check_runs');
    const statuses = await paged(read, `${root}/commits/${expectedHead}/status`, 'statuses');
    if (!greenChecks(runs, statuses, required, swarm, expectedHead)) return deny('Current exact-head CI is missing, incomplete, stale or not green');
    if (requiresReceipt) {
      if (!branch.protected || !await strictReceiptRule(read, root, rules, policy)) return deny('Independent acceptance requires an active strict, non-bypassable expected-app status ruleset on the destination');
      const matches = runs.filter(run => run.name === policy.context && run.app?.id === policy.app_id && run.head_sha === expectedHead);
      if (matches.length !== 1 || matches[0].status !== 'completed' || matches[0].conclusion !== 'success') return deny('Independent acceptance check is missing, ambiguous or failed');
      let receipt;
      try { receipt = JSON.parse(matches[0].output?.summary ?? ''); } catch { return deny('Independent acceptance receipt is malformed'); }
      const expected = { schema: 'rati.software.acceptance.v1', repo, pr: prNumber, head: expectedHead, base, baseRef, policyDigest, sourceDigest, criteriaDigest, outcome: 'pass' };
      if (!receipt || Object.keys(expected).some(key => receipt[key] !== expected[key])) return deny('Independent acceptance receipt is stale or does not bind exact source, head, base, policy and destination');
    }
    // Recheck current source, base and rules after all evidence reads. This
    // catches changes during evaluation; GitHub is still final authority and
    // there is no atomic compare for policy/source via the REST merge API.
    const last = await read(`${root}/pulls/${prNumber}`);
    const lastBranch = await read(`${root}/branches/${encodeURIComponent(baseRef)}`);
    if (last.state !== 'open' || last.draft !== false || last.head?.sha !== expectedHead || last.base?.sha !== base || last.base?.ref !== baseRef || lastBranch.commit?.sha !== base || jsonHash(last.body ?? '') !== jsonHash(pull.body ?? '') || (governed && last.title !== pull.title) || lastBranch.protected !== branch.protected || !Array.isArray(last.labels) || last.labels.some(label => ['pause-agent','status:blocked'].includes(label.name))) return deny('Publication inputs changed; re-evaluate before merge');
    for (const source of sources.slice(1)) {
      const latest = await read(`${root}/issues/${source.number}`);
      if (latest.number !== source.number || latest.pull_request || latest.title !== source.title || jsonHash(latest.body ?? '') !== jsonHash(source.body)) return deny('Source issue changed; re-evaluate before merge');
    }
    if (branch.protected) {
      const latestRules = await paged(read, `${root}/rules/branches/${encodeURIComponent(baseRef)}`);
      if (jsonHash(latestRules) !== jsonHash(rules) || jsonHash(lastBranch.protection ?? null) !== jsonHash(branch.protection ?? null)) return deny('Destination protection changed; re-evaluate before merge');
      if (requiresReceipt && !await strictReceiptRule(read, root, latestRules, policy)) return deny('Destination strict enforcement is no longer verifiable');
    }
    // A direct REST merge cannot atomically compare the reviewed base, issue
    // source or destination policy. Even strict up-to-date checks do not bind
    // the merge to base when it advances to an ancestor of an unchanged head.
    // For receipt-required work leave it for the existing native merge queue
    // with merge-group acceptance; this adapter does not enqueue or assert
    // that such an evaluator is deployed. Ordinary explicit legacy CI has no
    // base-sensitive acceptance contract.
    if (requiresReceipt) return { allowed: false, receiptVerified: true, reason: 'Independent receipt verified; direct merge lacks atomic base/source binding. Use a native merge queue with merge-group acceptance or separate reviewed manual integration.', head: expectedHead, base, policyDigest, sourceDigest, criteriaDigest };
    if (governed && publicationLane !== 'broker') return deny('Enrolled legacy merge requires the active broker lane with its worker veto; maintenance leaves the PR open for that lane or manual review');
    return { allowed: true, governed, reason: governed ? 'Explicit base legacy-ci policy and immutable origin with no acceptance checklist; exact-head CI verified' : 'Repository not enrolled in RATi Workflow; existing exact-head CI only', head: expectedHead, base, policyDigest, sourceDigest, criteriaDigest };
  } catch (error) {
    return deny(`Publication evidence unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function githubReader(token) {
  return async path => {
    const res = await fetch(`https://api.github.com${path}`, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'User-Agent': 'cenetex-agent-merge-gate', 'X-GitHub-Api-Version': '2022-11-28' },
      redirect: 'error', signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`GitHub evidence read failed (${res.status})`);
    return res.json();
  };
}

async function authorizeMerge(input, token) {
  if (!token) return deny('Trusted GitHub token unavailable for publication evidence');
  return evaluateMergeGate({ ...input, enforcedRepos: configuredRepos() }, githubReader(token));
}

module.exports = { evaluateMergeGate, authorizeMerge, checklist, linkedIssues, originRecord, isGovernedRepo };

if (require.main === module) {
  const fs = require('node:fs');
  const [repo, pr, expectedHead, issue, worker] = process.argv.slice(2);
  if (repo === 'enrolled') {
    try { process.exitCode = isGovernedRepo(pr) ? 0 : 1; } catch { process.exitCode = 2; }
  } else if (repo === 'origin') {
    try { console.log(JSON.stringify(originRecord(JSON.parse(fs.readFileSync(0, 'utf8')), Number(pr)))); }
    catch { process.exitCode = 2; }
  } else {
    let origin;
    try { origin = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { /* Fail closed below. */ }
    authorizeMerge({ repo, prNumber: Number(pr), expectedHead, issueNumber: issue ? Number(issue) : undefined, workerReport: worker === 'invalid' ? false : undefined, publisherAppId: Number(process.env.GITHUB_PUBLISHER_APP_ID), origin, publicationLane: 'broker' }, process.env.GH_TOKEN || process.env.GITHUB_TOKEN).then(result => {
      console.log(JSON.stringify(result));
      process.exitCode = result.allowed ? 0 : 2;
    });
  }
}
