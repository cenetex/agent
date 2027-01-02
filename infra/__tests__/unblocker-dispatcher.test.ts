/**
 * Tests for the unblocker action dispatcher (issue #389).
 *
 * Each action path is tested with a mocked GitHub API (global.fetch) and
 * mocked AWS SDK clients. The pure dispatching logic is exercised through
 * the exported helper functions and dispatchSnapshot.
 */

import { createHash } from "node:crypto";
import {
  ClassifiedItem,
  ClassifiedSnapshot,
  handleFakeFailure,
  handleTransientRetryable,
  handleCiRealFailure,
  handleCascadeDuplicate,
  handleGenuine,
  dispatchSnapshot,
  readLoopTracker,
  recordPass,
  isRepoEnabled,
} from "../lib/unblocker/dispatcher";

// ---------------------------------------------------------------------------
// Mock AWS SDK clients
//
// The jest.mock factories below are hoisted above these declarations, and the
// ESM import of ../lib/unblocker/dispatcher runs earlier still, so each factory
// must not read these consts at module-evaluation time. Each `send` therefore
// defers to a call-time arrow rather than capturing the mock directly.
// ---------------------------------------------------------------------------

const mockS3Send = jest.fn();
const mockSsmSend = jest.fn();
const mockCwSend = jest.fn();

jest.mock("@aws-sdk/client-s3", () => ({
  S3Client: jest.fn().mockImplementation(() => ({ send: (...args: any[]) => mockS3Send(...args) })),
  GetObjectCommand: jest.fn().mockImplementation((input: any) => input),
  PutObjectCommand: jest.fn().mockImplementation((input: any) => input),
  ListObjectsV2Command: jest.fn().mockImplementation((input: any) => input),
}));
jest.mock("@aws-sdk/client-ssm", () => ({
  SSMClient: jest.fn().mockImplementation(() => ({ send: (...args: any[]) => mockSsmSend(...args) })),
  GetParameterCommand: jest.fn().mockImplementation((input: any) => input),
}));
jest.mock("@aws-sdk/client-cloudwatch", () => ({
  CloudWatchClient: jest.fn().mockImplementation(() => ({ send: (...args: any[]) => mockCwSend(...args) })),
  // Without this the constructor is undefined, publishMetrics throws, and its
  // own try/catch swallows the error -- so the metric silently never publishes.
  PutMetricDataCommand: jest.fn().mockImplementation((input: any) => input),
}));

// Mock getInstallationToken so dispatchSnapshot's tokenResolver works.
jest.mock("../lib/types", () => ({
  ...jest.requireActual("../lib/types"),
  getInstallationToken: jest.fn().mockResolvedValue("mock-token"),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockGithubResponse(body: any, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function captureFetchCalls(fetchMock: jest.SpyInstance): Array<{ url: string; method: string; body: any }> {
  return fetchMock.mock.calls.map((call: any[]) => {
    const url = call[0] as string;
    const init = (call[1] || {}) as RequestInit;
    let body: any = null;
    if (init.body) {
      try {
        body = JSON.parse(init.body as string);
      } catch {
        body = init.body;
      }
    }
    return { url, method: init.method ?? "GET", body };
  });
}

function makeItem(overrides: Partial<ClassifiedItem> = {}): ClassifiedItem {
  return {
    repo_slug: "owner/repo",
    number: 42,
    is_pr: true,
    title: "Test PR",
    github_url: "https://github.com/owner/repo/pull/42",
    classification: "fake_failure",
    head_sha: "a".repeat(40),
    mergeable: true,
    check_runs_summary: {
      total: 3,
      failed: 0,
      pending: 0,
      passed: 3,
      failed_checks: [],
    },
    rationale: null,
    last_updated: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    ...overrides,
  };
}

function makeBudget() {
  return { merges: 0, labelChanges: 0, issueCreations: 0, exceeded: false };
}

// Keyed S3 store. The previous helper chained mockImplementationOnce, which
// assumed a strict call order; the real sequence interleaves reads and writes
// (get tracker, put tracker, get tracker, ...), so a handler registered for one
// key was consumed by another key's write and threw NoSuchKey out of recordPass.
const s3Objects = new Map<string, string | null>();
const s3Writes: Array<{ key: string; body: string }> = [];

function noSuchKey(): Error {
  const err = new Error("NoSuchKey");
  (err as any).name = "NoSuchKey";
  return err;
}

// Register the body an S3 GetObject should return for a key. null means the
// object does not exist, which is the normal first-run case.
function mockS3GetObjectBody(key: string, content: string | null): void {
  s3Objects.set(key, content);
}

function installS3Store(): void {
  s3Objects.clear();
  s3Writes.length = 0;
  mockS3Send.mockImplementation(async (cmd: any) => {
    // The mocked command constructors are identity functions, so a PutObject
    // is distinguished from a GetObject by carrying a Body.
    // Writes are accepted and recorded for assertions, but deliberately do not
    // change what a later read returns: each test states the tracker state it
    // wants up front, and letting recordPass overwrite it made loop detection
    // observe passes the test never set up.
    if (cmd?.Body !== undefined) {
      s3Writes.push({ key: cmd.Key, body: String(cmd.Body) });
      return {};
    }
    if (!s3Objects.has(cmd?.Key)) throw noSuchKey();
    const content = s3Objects.get(cmd.Key);
    if (content === null) throw noSuchKey();
    return { Body: { transformToString: async () => content } };
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("unblocker dispatcher", () => {
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    installS3Store();
    // GitHub returns 201 Created for comment and issue creation, and the
    // dispatcher asserts those exact statuses. A blanket 200 made every
    // dry-run path throw before it could assert that nothing was mutated.
    fetchMock = jest
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input: any, init: any = {}) => {
        const method = String(init?.method ?? "GET").toUpperCase();
        const href = String(input);
        if (method === "POST" && /\/(comments|issues)$/.test(href)) {
          return mockGithubResponse({ id: 1 }, 201);
        }
        return mockGithubResponse({});
      });
  });

  afterEach(() => {
    fetchMock.mockRestore();
  });

  // -----------------------------------------------------------------------
  // Genuine (no-op)
  // -----------------------------------------------------------------------
  describe("genuine classification", () => {
    it("produces a no-op action", () => {
      const item = makeItem({ classification: "genuine" });
      const action = handleGenuine(item, false);
      expect(action.action).toBe("noop");
      expect(action.classification).toBe("genuine");
      expect(action.success).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // Fake failure
  // -----------------------------------------------------------------------
  describe("fake failure action path", () => {
    it("merges PR and closes issue when checks green and hold elapsed", async () => {
      const item = makeItem({ classification: "fake_failure", is_pr: true });
      const head = "a".repeat(40), base = "b".repeat(40), tree = "c".repeat(40), dir = "d".repeat(40);
      const bytes = Buffer.from('{"version":1,"mode":"legacy-ci"}');
      const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      s3Objects.set("feedback-origins/owner/repo/42.json", JSON.stringify({ repo_slug: "owner/repo", pr_number: 42, task_id: "fixture", task_mode: "pull_request", source_version: 1, source_number: 42, source_issue_numbers: [], source_has_checklist: false, source_body_digest: "a".repeat(64) }));
      fetchMock.mockImplementation(async (input: any, init: any = {}) => {
        const path = String(input);
        if (path.endsWith("/pulls/42/merge")) return mockGithubResponse({ merged: true, sha: "deadbeef" });
        if (path.endsWith("/pulls/42")) return mockGithubResponse({ number: 42, state: "open", draft: false, body: "Legacy PR without checklist", labels: [], head: { sha: head }, base: { sha: base, ref: "main", repo: { full_name: "owner/repo" } } });
        if (path.endsWith("/branches/main")) return mockGithubResponse({ protected: false, commit: { sha: base } });
        if (path.endsWith(`/git/commits/${base}`)) return mockGithubResponse({ sha: base, tree: { sha: tree } });
        if (path.endsWith(`/git/trees/${tree}`)) return mockGithubResponse({ truncated: false, tree: [{ path: ".github", type: "tree", sha: dir }] });
        if (path.endsWith(`/git/trees/${dir}`)) return mockGithubResponse({ truncated: false, tree: [{ path: "rati-workflow.json", type: "blob", mode: "100644", sha: blob }] });
        if (path.endsWith(`/git/blobs/${blob}`)) return mockGithubResponse({ sha: blob, encoding: "base64", size: bytes.length, content: bytes.toString("base64") });
        if (path.includes("/check-runs?")) return mockGithubResponse({ total_count: 1, check_runs: [{ name: "CI", head_sha: head, status: "completed", conclusion: "success" }] });
        if (path.includes("/status?")) return mockGithubResponse({ total_count: 0, statuses: [] });
        return mockGithubResponse({});
      });

      const actions = await handleFakeFailure(item, "token", false, makeBudget(), 10);

      const merge = actions.find((a) => a.action === "merge_pr");
      const close = actions.find((a) => a.action === "close");
      expect(merge?.success).toBe(true);
      expect(close?.success).toBe(true);

      const calls = captureFetchCalls(fetchMock);
      expect(calls.some((c) => c.url.includes("/pulls/42/merge") && c.method === "PUT")).toBe(true);
      expect(calls.some((c) => c.url.includes("/issues/42") && c.method === "PATCH" && c.body?.state === "closed")).toBe(true);
    });

    it("an enrolled repository cannot merge or close when durable origin is missing", async () => {
      const oldList = process.env.RATI_WORKFLOW_ENFORCED_REPOS;
      const oldBucket = process.env.WORKFLOW_ORIGINS_BUCKET;
      process.env.RATI_WORKFLOW_ENFORCED_REPOS = "owner/repo";
      process.env.WORKFLOW_ORIGINS_BUCKET = "durable-origin-fixture";
      try {
        const actions = await handleFakeFailure(makeItem(), "token", false, makeBudget(), 10);
        expect(actions.find(a => a.action === "merge_pr")?.message).toContain("immutable task origin unavailable");
        expect(actions.find(a => a.action === "close")).toBeUndefined();
        expect(captureFetchCalls(fetchMock).some(c => c.method === "PUT" && c.url.includes("/merge"))).toBe(false);
      } finally {
        if (oldList === undefined) delete process.env.RATI_WORKFLOW_ENFORCED_REPOS; else process.env.RATI_WORKFLOW_ENFORCED_REPOS = oldList;
        if (oldBucket === undefined) delete process.env.WORKFLOW_ORIGINS_BUCKET; else process.env.WORKFLOW_ORIGINS_BUCKET = oldBucket;
      }
    });

    it("does not merge or close after current publication evidence is denied", async () => {
      const item = makeItem({ classification: "fake_failure", is_pr: true });
      // The stale collector snapshot says green, but the fresh GitHub reads fail.
      fetchMock.mockResolvedValue(mockGithubResponse({}, 403));
      const actions = await handleFakeFailure(item, "token", false, makeBudget(), 10);
      expect(actions.find(a => a.action === "merge_pr")?.success).toBe(false);
      expect(actions.find(a => a.action === "close")).toBeUndefined();
      const calls = captureFetchCalls(fetchMock);
      expect(calls.some(c => c.method === "PUT" && c.url.includes("/merge"))).toBe(false);
      expect(calls.some(c => c.method === "PATCH" && c.body?.state === "closed")).toBe(false);
    });

    it("skips merge when checks are not green", async () => {
      const item = makeItem({
        classification: "fake_failure",
        check_runs_summary: { total: 3, failed: 1, pending: 0, passed: 2, failed_checks: ["lint"] },
      });

      const actions = await handleFakeFailure(item, "token", false, makeBudget(), 10);
      expect(actions).toHaveLength(1);
      expect(actions[0].action).toBe("noop");
    });

    it("waits when hold period not elapsed", async () => {
      const item = makeItem({
        classification: "fake_failure",
        last_updated: new Date().toISOString(),
      });

      const actions = await handleFakeFailure(item, "token", false, makeBudget(), 10);
      expect(actions[0].action).toBe("hold");
    });

    it("dry-run posts a comment without mutating", async () => {
      const item = makeItem({ classification: "fake_failure" });
      const actions = await handleFakeFailure(item, "token", true, makeBudget(), 10);

      const merge = actions.find((a) => a.action === "merge_pr");
      expect(merge?.dry_run).toBe(true);

      const calls = captureFetchCalls(fetchMock);
      // Should only have posted a comment, not merged.
      expect(calls.some((c) => c.method === "PUT" && c.url.includes("/merge"))).toBe(false);
      expect(calls.some((c) => c.method === "POST" && c.url.includes("/comments"))).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // Transient retryable
  // -----------------------------------------------------------------------
  describe("transient retryable action path", () => {
    it("re-adds agent label on first pass (no backoff)", async () => {
      const item = makeItem({ classification: "transient_retryable" });
      mockS3GetObjectBody("unblocker/loop-tracker/owner/repo/42.json", null);

      const actions = await handleTransientRetryable(item, "token", false, makeBudget());
      const label = actions.find((a) => a.action === "add_label");
      expect(label?.success).toBe(true);

      const calls = captureFetchCalls(fetchMock);
      expect(calls.some((c) => c.url.includes("/issues/42/labels") && c.method === "POST" && c.body?.labels?.includes("agent"))).toBe(true);
    });

    it("respects exponential backoff on subsequent passes", async () => {
      const recentPass = new Date(Date.now() - 60 * 1000).toISOString(); // 1 min ago
      mockS3GetObjectBody(
        "unblocker/loop-tracker/owner/repo/42.json",
        JSON.stringify({ repo_slug: "owner/repo", number: 42, passes: [recentPass], frozen: false, updated_at: recentPass })
      );

      const item = makeItem({ classification: "transient_retryable" });
      const actions = await handleTransientRetryable(item, "token", false, makeBudget());
      expect(actions[0].action).toBe("backoff");
    });

    it("escalates after max retries exceeded", async () => {
      const oldPasses = [
        new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        new Date(Date.now() - 55 * 60 * 1000).toISOString(),
        new Date(Date.now() - 50 * 60 * 1000).toISOString(),
        new Date(Date.now() - 45 * 60 * 1000).toISOString(),
      ];
      mockS3GetObjectBody(
        "unblocker/loop-tracker/owner/repo/42.json",
        JSON.stringify({ repo_slug: "owner/repo", number: 42, passes: oldPasses, frozen: false, updated_at: oldPasses[3] })
      );

      const item = makeItem({ classification: "transient_retryable" });
      const actions = await handleTransientRetryable(item, "token", false, makeBudget());
      expect(actions[0].action).toBe("noop");
      expect(actions[0].message).toContain("Max transient retries");
    });

    it("dry-run does not add label", async () => {
      const item = makeItem({ classification: "transient_retryable" });
      mockS3GetObjectBody("unblocker/loop-tracker/owner/repo/42.json", null);

      const actions = await handleTransientRetryable(item, "token", true, makeBudget());
      const label = actions.find((a) => a.action === "add_label");
      expect(label?.dry_run).toBe(true);

      const calls = captureFetchCalls(fetchMock);
      // Only the dry-run comment, not the label POST.
      expect(calls.some((c) => c.url.includes("/labels") && c.method === "POST")).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // CI-real failure
  // -----------------------------------------------------------------------
  describe("ci-real failure action path", () => {
    it("creates a follow-up issue and re-adds agent label", async () => {
      const item = makeItem({
        classification: "ci_real_failure",
        check_runs_summary: { total: 2, failed: 1, pending: 0, passed: 1, failed_checks: ["lint"] },
      });
      fetchMock
        .mockResolvedValueOnce(mockGithubResponse({ number: 99 }, 201))
        .mockResolvedValueOnce(mockGithubResponse({}, 200));

      const actions = await handleCiRealFailure(item, "token", false, makeBudget());
      const create = actions.find((a) => a.action === "create_issue");
      const label = actions.find((a) => a.action === "add_label");
      expect(create?.success).toBe(true);
      expect(label?.success).toBe(true);

      const calls = captureFetchCalls(fetchMock);
      expect(calls.some((c) => c.url.includes("/repos/owner/repo/issues") && c.method === "POST" && c.body?.labels?.includes("agent"))).toBe(true);
    });

    it("dry-run does not create issue", async () => {
      const item = makeItem({ classification: "ci_real_failure" });
      const actions = await handleCiRealFailure(item, "token", true, makeBudget());
      const create = actions.find((a) => a.action === "create_issue");
      expect(create?.dry_run).toBe(true);

      const calls = captureFetchCalls(fetchMock);
      // The collection endpoint only — /issues/42/comments contains this path
      // and is a legitimate dry-run comment.
      expect(calls.some((c) => c.method === "POST" && /\/repos\/owner\/repo\/issues$/.test(c.url))).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Cascade duplicate
  // -----------------------------------------------------------------------
  describe("cascade duplicate action path", () => {
    it("picks most-recent as representative and closes others", async () => {
      const items = [
        makeItem({ number: 10, classification: "cascade_duplicate", last_updated: new Date(Date.now() - 60 * 60 * 1000).toISOString() }),
        makeItem({ number: 11, classification: "cascade_duplicate", last_updated: new Date(Date.now() - 30 * 60 * 1000).toISOString() }),
        makeItem({ number: 12, classification: "cascade_duplicate", last_updated: new Date(Date.now() - 10 * 60 * 1000).toISOString() }),
      ];

      const actions = await handleCascadeDuplicate(items, "token", false, makeBudget());
      const closes = actions.filter((a) => a.action === "close");
      expect(closes).toHaveLength(2);
      const closedNumbers = closes.map((a) => a.number).sort((a, b) => a - b);
      expect(closedNumbers).toEqual([10, 11]);

      const calls = captureFetchCalls(fetchMock);
      // Should have posted linking comments and PATCHed to close.
      expect(calls.filter((c) => c.method === "PATCH" && c.body?.state === "closed").length).toBe(2);
    });

    it("does nothing for a single item", async () => {
      const actions = await handleCascadeDuplicate([makeItem({ classification: "cascade_duplicate" })], "token", false, makeBudget());
      expect(actions).toHaveLength(0);
    });

    it("dry-run does not close duplicates", async () => {
      const items = [
        makeItem({ number: 10, classification: "cascade_duplicate", last_updated: new Date(Date.now() - 60 * 60 * 1000).toISOString() }),
        makeItem({ number: 11, classification: "cascade_duplicate", last_updated: new Date(Date.now() - 10 * 60 * 1000).toISOString() }),
      ];
      const actions = await handleCascadeDuplicate(items, "token", true, makeBudget());
      const closes = actions.filter((a) => a.action === "close");
      expect(closes).toHaveLength(1);
      expect(closes[0].dry_run).toBe(true);

      const calls = captureFetchCalls(fetchMock);
      expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Loop detection
  // -----------------------------------------------------------------------
  describe("loop detection", () => {
    it("writes loop tracker to S3 at unblocker/loop-tracker/{repo}/{number}.json", async () => {
      mockS3GetObjectBody("unblocker/loop-tracker/owner/repo/42.json", null);

      const { frozen } = await recordPass("owner/repo", 42);
      expect(frozen).toBe(false);

      const putWithKey = mockS3Send.mock.calls.find((call: any[]) => call[0]?.Key === "unblocker/loop-tracker/owner/repo/42.json");
      expect(putWithKey).toBeDefined();
    });

    it("freezes after more than 3 passes in 24h", async () => {
      const passes = [
        new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        new Date(Date.now() - 55 * 60 * 1000).toISOString(),
        new Date(Date.now() - 50 * 60 * 1000).toISOString(),
      ];
      mockS3GetObjectBody(
        "unblocker/loop-tracker/owner/repo/42.json",
        JSON.stringify({ repo_slug: "owner/repo", number: 42, passes, frozen: false, updated_at: passes[2] })
      );

      const { frozen } = await recordPass("owner/repo", 42);
      expect(frozen).toBe(true);
    });

    it("purges passes older than 24h", async () => {
      const oldPass = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
      const recentPass = new Date(Date.now() - 60 * 1000).toISOString();
      mockS3GetObjectBody(
        "unblocker/loop-tracker/owner/repo/42.json",
        JSON.stringify({ repo_slug: "owner/repo", number: 42, passes: [oldPass, recentPass], frozen: false, updated_at: recentPass })
      );

      const entry = await readLoopTracker("owner/repo", 42);
      expect(entry.passes).toHaveLength(1);
    });
  });

  // -----------------------------------------------------------------------
  // Per-repo enable flag
  // -----------------------------------------------------------------------
  describe("per-repo enable flag", () => {
    it("returns true when unblocker:enabled label exists", async () => {
      fetchMock.mockResolvedValue(mockGithubResponse({}, 200));
      const enabled = await isRepoEnabled("owner/repo", "token");
      expect(enabled).toBe(true);
    });

    it("returns false by default (no label, no UNBLOCKER.md)", async () => {
      fetchMock
        .mockResolvedValueOnce(mockGithubResponse({}, 404)) // label
        .mockResolvedValueOnce(mockGithubResponse({}, 404)); // UNBLOCKER.md
      const enabled = await isRepoEnabled("owner/repo", "token");
      expect(enabled).toBe(false);
    });

    it("returns true when .github/UNBLOCKER.md exists", async () => {
      fetchMock
        .mockResolvedValueOnce(mockGithubResponse({}, 404)) // label
        .mockResolvedValueOnce(mockGithubResponse("# unblocker", 200)); // UNBLOCKER.md
      const enabled = await isRepoEnabled("owner/repo", "token");
      expect(enabled).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // Action budget
  // -----------------------------------------------------------------------
  describe("action budget", () => {
    it("hard stops merges at 5", async () => {
      const budget = { merges: 5, labelChanges: 0, issueCreations: 0, exceeded: false };
      const item = makeItem({ classification: "fake_failure" });
      const actions = await handleFakeFailure(item, "token", false, budget, 10);
      const merge = actions.find((a) => a.action === "merge_pr");
      expect(merge).toBeUndefined();
      expect(budget.exceeded).toBe(true);
    });

    it("hard stops label changes at 10", async () => {
      const budget = { merges: 0, labelChanges: 10, issueCreations: 0, exceeded: false };
      const item = makeItem({ classification: "transient_retryable" });
      mockS3GetObjectBody("unblocker/loop-tracker/owner/repo/42.json", null);
      const actions = await handleTransientRetryable(item, "token", false, budget);
      const label = actions.find((a) => a.action === "add_label");
      expect(label).toBeUndefined();
      expect(budget.exceeded).toBe(true);
    });

    it("hard stops issue creations at 5", async () => {
      const budget = { merges: 0, labelChanges: 0, issueCreations: 5, exceeded: false };
      const item = makeItem({ classification: "ci_real_failure" });
      const actions = await handleCiRealFailure(item, "token", false, budget);
      const create = actions.find((a) => a.action === "create_issue");
      expect(create?.success).toBe(false);
      expect(budget.exceeded).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // dispatchSnapshot integration
  // -----------------------------------------------------------------------
  describe("dispatchSnapshot", () => {
    function makeSnapshot(items: ClassifiedItem[]): ClassifiedSnapshot {
      return {
        snapshot_id: "snap-1",
        classified_at: new Date().toISOString(),
        repos: { "owner/repo": { items } },
      };
    }

    it("dry-run by default (repo not enabled) produces would-do comments", async () => {
      const snapshot = makeSnapshot([
        makeItem({ classification: "fake_failure", is_pr: true }),
        makeItem({ classification: "genuine", number: 50 }),
      ]);
      mockS3GetObjectBody("unblocker/loop-tracker/owner/repo/42.json", null);
      mockS3GetObjectBody("unblocker/loop-tracker/owner/repo/50.json", null);

      const result = await dispatchSnapshot(
        snapshot,
        async () => "token",
        async () => false,
        10
      );

      const dryRunActions = result.actions.filter((a) => a.dry_run);
      expect(dryRunActions.length).toBeGreaterThan(0);
      const calls = captureFetchCalls(fetchMock);
      // No mutations in dry-run mode.
      expect(calls.some((c) => c.method === "PUT")).toBe(false);
      expect(calls.some((c) => c.method === "PATCH" && c.body?.state === "closed")).toBe(false);
    });

    it("mutates when repo is enabled", async () => {
      const snapshot = makeSnapshot([
        makeItem({ classification: "transient_retryable", is_pr: false, number: 30 }),
      ]);
      fetchMock.mockResolvedValue(mockGithubResponse({}, 200));
      mockS3GetObjectBody("unblocker/loop-tracker/owner/repo/30.json", null);

      const result = await dispatchSnapshot(
        snapshot,
        async () => "token",
        async () => true,
        10
      );

      const label = result.actions.find((a) => a.action === "add_label");
      expect(label?.dry_run).toBe(false);
      expect(label?.success).toBe(true);
    });

    it("publishes CloudWatch metric UnblockerDispatcher.ActionsByCategory", async () => {
      const snapshot = makeSnapshot([makeItem({ classification: "genuine", number: 60 })]);
      mockS3GetObjectBody("unblocker/loop-tracker/owner/repo/60.json", null);

      await dispatchSnapshot(snapshot, async () => "token", async () => false, 10);

      expect(mockCwSend).toHaveBeenCalled();
      const metricCall = mockCwSend.mock.calls[0][0];
      expect(metricCall.Namespace).toBe("UnblockerDispatcher");
      expect(metricCall.MetricData.some((m: any) => m.MetricName === "ActionsByCategory")).toBe(true);
    });

    it("freezes items that exceed loop threshold", async () => {
      const passes = [
        new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        new Date(Date.now() - 55 * 60 * 1000).toISOString(),
        new Date(Date.now() - 50 * 60 * 1000).toISOString(),
      ];
      mockS3GetObjectBody(
        "unblocker/loop-tracker/owner/repo/42.json",
        JSON.stringify({ repo_slug: "owner/repo", number: 42, passes, frozen: false, updated_at: passes[2] })
      );

      const snapshot = makeSnapshot([makeItem({ classification: "transient_retryable" })]);
      const result = await dispatchSnapshot(snapshot, async () => "token", async () => true, 10);

      const freeze = result.actions.find((a) => a.action === "freeze");
      expect(freeze).toBeDefined();
    });
  });
});
