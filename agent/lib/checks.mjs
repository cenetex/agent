import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function api(path, paged = false) {
  const args = paged ? ['--paginate', '--slurp'] : [];
  return JSON.parse(execFileSync('gh', ['api', path, ...args], {
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30000,
  }));
}

function flatten(pages, field) {
  if (!pages.length) throw new Error('Missing check pages');
  const items = pages.flatMap(page => {
    if (!Array.isArray(page[field]) || page.total_count !== pages[0].total_count) {
      throw new Error('Inconsistent check pages');
    }
    return page[field];
  });
  if (items.length !== pages[0].total_count) throw new Error('Incomplete check pages');
  return items;
}

// Both issue verification and PR polling consume this report. Only advisory
// checks named here can fail without blocking, and repository rules win.
export function evaluate(repo, pr, sha, get = api) {
  const root = 'repos/' + repo;
  const unknown = { state: 'unknown', failures: [] };
  if (!/^[0-9a-f]{40}$/.test(sha)) return unknown;
  const pull = get(root + '/pulls/' + pr);
  if (pull.head.sha !== sha || !pull.base.ref) return unknown;
  const base = encodeURIComponent(pull.base.ref);
  const branch = get(root + '/branches/' + base);
  const required = [];
  if (typeof branch.protected !== 'boolean') return unknown;
  if (branch.protected) {
    const classic = branch.protection?.required_status_checks;
    for (const context of classic?.contexts ?? []) required.push({ context });
    for (const check of classic?.checks ?? []) required.push(check);
    const rules = get(root + '/rules/branches/' + base + '?per_page=100', true).flat();
    for (const rule of rules) {
      if (rule.type === 'required_status_checks') {
        for (const check of rule.parameters.required_status_checks) {
          required.push({ context: check.context, app_id: check.integration_id });
        }
      }
    }
  }
  const swarm = ['cenetex/swarm', 'atimics/swarm'].includes(repo.toLowerCase());
  if (swarm) required.push({ context: 'CI' });
  const commit = root + '/commits/' + sha;
  const runs = flatten(get(commit + '/check-runs?filter=latest&per_page=100', true), 'check_runs');
  const statuses = flatten(get(commit + '/status?per_page=100', true), 'statuses');
  if (runs.some(run => run.head_sha !== sha)) return unknown;
  const checks = [
    ...runs.map(run => ({
      name: run.name, app: run.app?.id, done: run.status === 'completed', result: run.conclusion,
    })),
    ...statuses.map(status => ({
      name: status.context, app: null, done: status.state !== 'pending', result: status.state,
    })),
  ];
  const failures = new Set();
  let pending = false;
  let passed = false;
  for (const { context, app_id } of required) {
    if (!checks.some(check => check.name === context && (!(app_id > 0) || check.app === app_id))) {
      pending = true;
    }
  }
  for (const check of checks) {
    const mandatory = required.some(rule => rule.context === check.name);
    if (!mandatory && swarm && check.name === 'Lockfile composes with main') continue;
    if (!check.done) pending = true;
    else if (check.result === 'success') passed = true;
    else if (mandatory || !['skipped', 'neutral'].includes(check.result)) failures.add(check.name);
  }
  const state = failures.size ? 'failure' : pending ? 'pending' : passed ? 'success' : 'unknown';
  return { state, failures: [...failures] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(evaluate(...process.argv.slice(2))));
  } catch {
    console.log(JSON.stringify({ state: 'unknown', failures: [] }));
  }
}
