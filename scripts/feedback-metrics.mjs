// Read one repository's private task counters and issue outcome index offline.
// Output only cohort totals. Missing counters and pending checks are unknown.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const json = path => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;

function readTask(dir) {
  const task = json(join(dir, 'feedback-result.json'));
  if (!task || task.canary) return null;
  const stats = json(join(dir, 'feedback-usage.json'));
  let tokens = 0;
  for (let i = 1; i <= task.attempts; i++) {
    const usage = json(join(dir, 'usage-task-' + i + '.json'));
    if (!Number.isSafeInteger(usage?.input) || !Number.isSafeInteger(usage?.output)) {
      tokens = null;
      break;
    }
    // Cached tokens are already included in input.
    tokens += usage.input + usage.output;
  }
  return { ...task, stats, tokens };
}

export function summarize(dir, index) {
  const tasks = readdirSync(dir).map(name => readTask(join(dir, name))).filter(Boolean)
    .sort((a,b) => a.created.localeCompare(b.created));
  const groups = new Map();
  for (const issue of new Set(tasks.map(t => t.issue).filter(Boolean))) {
    const attempts = tasks.filter(t => t.issue === issue);
    const first = attempts[0];
    const cohort = !first.stats ? 'unmeasured' : first.stats.loaded > 0 ? 'with' : 'without';
    const key = JSON.stringify([first.model, cohort]);
    const totals = groups.get(key) ?? {
      model: first.model, cohort, issues: 0, selected: 0, loaded: 0,
      firstPassed: 0, firstKnown: 0, merged: 0, meteredMerges: 0, tokens: 0,
    };
    totals.issues++;
    for (const t of attempts) {
      totals.selected += t.stats?.selected ?? 0;
      totals.loaded += t.stats?.loaded ?? 0;
    }
    if (first.attempts === 1 && first.head && ['success', 'failure'].includes(first.ci)) {
      totals.firstKnown++;
      if (first.ci === 'success') totals.firstPassed++;
    }
    const prs = new Set(attempts.map(t => t.pr).filter(Boolean));
    const merged = index.examples.find(e => e.issue_number === issue && e.outcome === 'merged'
      && e.outcome_at >= first.created);
    if (merged) {
      totals.merged++;
      prs.add(merged.pr_number);
      const work = tasks.filter(t => (t.issue === issue || (!t.issue && prs.has(t.pr)))
        && t.created <= merged.outcome_at);
      if (work.length && work.every(t => t.tokens !== null)) {
        totals.meteredMerges++;
        totals.tokens += work.reduce((n, t) => n + t.tokens, 0);
      }
    }
    groups.set(key, totals);
  }
  return [...groups.values()].map(t => ({
    ...t,
    firstPassRate: t.firstKnown ? t.firstPassed / t.firstKnown : null,
    tokensPerMergedIssue: t.meteredMerges ? t.tokens / t.meteredMerges : null,
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, index] = process.argv.slice(2);
  console.log(JSON.stringify(summarize(dir, json(index)), null, 2));
}
