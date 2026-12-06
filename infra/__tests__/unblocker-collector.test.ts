import { CloudWatchClient } from "@aws-sdk/client-cloudwatch";
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SSMClient } from "@aws-sdk/client-ssm";
import { handler } from "../lib/unblocker/collector";
import type { FailureSnapshot } from "../lib/unblocker/types";

jest.mock("../lib/types", () => ({ getInstallationToken: async () => "test-token" }));

function item(number: number, labels: string[], isPR = false) {
  return {
    number, title: `Item ${number}`, html_url: `https://github.com/org/repo/issues/${number}`,
    created_at: "2026-11-01", updated_at: "2026-11-02", body: null,
    labels: labels.map(name => ({ name })), ...(isPR ? { pull_request: {} } : {}),
  };
}

function task(task_id: string, issue_number: number, status: string, created_at: string, error_message = "") {
  return { task_id, issue_number, status, created_at, error_message, failure_category: task_id };
}

const respond = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });

describe("unblocker collector", () => {
  const originalRepos = process.env.MONITORED_REPOS;
  const originalAliasesParam = process.env.COLLECTOR_REPO_ALIASES_PARAM;
  const ssm = jest.fn();
  const s3 = jest.fn();
  const fetchMock = jest.fn();
  const log = jest.fn();

  beforeEach(() => {
    process.env.MONITORED_REPOS = "org/repo";
    delete process.env.COLLECTOR_REPO_ALIASES_PARAM;
    jest.spyOn(S3Client.prototype, "send").mockImplementation(s3.mockReset());
    jest.spyOn(SSMClient.prototype, "send").mockImplementation(ssm.mockReset().mockResolvedValue({ Parameter: { Value: "test" } }));
    jest.spyOn(CloudWatchClient.prototype, "send").mockImplementation(jest.fn().mockResolvedValue({}));
    jest.spyOn(global, "fetch").mockImplementation(fetchMock.mockReset());
    jest.spyOn(console, "log").mockImplementation(log.mockReset());
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    if (originalRepos === undefined) delete process.env.MONITORED_REPOS;
    else process.env.MONITORED_REPOS = originalRepos;
    if (originalAliasesParam === undefined) delete process.env.COLLECTOR_REPO_ALIASES_PARAM;
    else process.env.COLLECTOR_REPO_ALIASES_PARAM = originalAliasesParam;
    jest.restoreAllMocks();
  });

  function snapshot(): FailureSnapshot {
    const writes = s3.mock.calls.map(([command]) => command).filter(command => command instanceof PutObjectCommand);
    expect(writes).toHaveLength(2);
    expect(writes[0].input.Body).toBe(writes[1].input.Body);
    const body = writes[1].input.Body;
    if (typeof body !== "string") throw new Error("Expected JSON snapshot text");
    return JSON.parse(body);
  }

  function readCounts() {
    const lines = log.mock.calls.map(([line]) => line).filter(line => line.startsWith('{"event":"collector_s3_reads"'));
    expect(lines).toHaveLength(1);
    return JSON.parse(lines[0]);
  }

  it("scans a transferred repository once using its canonical name", async () => {
    process.env.MONITORED_REPOS = "old/repo,NEW/NAME,org/other";
    process.env.COLLECTOR_REPO_ALIASES_PARAM = "/test/repo-aliases";
    ssm.mockImplementation(async command => ({ Parameter: { Value:
      command.input.Name === "/test/repo-aliases" ? JSON.stringify({ "Old/Repo": "new/Name" }) : "test",
    } }));
    fetchMock.mockImplementation(async () => respond([]));
    s3.mockResolvedValue({});
    await handler();
    expect(Object.keys(snapshot().repos)).toEqual(["new/Name", "org/other"]);
    expect(fetchMock.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      "/repos/new/Name/issues", "/repos/new/Name/issues", "/repos/org/other/issues", "/repos/org/other/issues",
    ]);
  });

  it("uses the configured repos when no alias parameter has been created", async () => {
    process.env.COLLECTOR_REPO_ALIASES_PARAM = "/test/repo-aliases";
    ssm.mockImplementation(async command => {
      if (command.input.Name === "/test/repo-aliases") {
        throw Object.assign(new Error("missing"), { name: "ParameterNotFound" });
      }
      return { Parameter: { Value: "test" } };
    });
    fetchMock.mockImplementation(async () => respond([]));
    s3.mockResolvedValue({});
    await handler();
    expect(Object.keys(snapshot().repos)).toEqual(["org/repo"]);
  });

  it("rejects an invalid mapping before overwriting a snapshot", async () => {
    process.env.COLLECTOR_REPO_ALIASES_PARAM = "/test/repo-aliases";
    ssm.mockResolvedValue({ Parameter: { Value: JSON.stringify({ "old/repo": "invalid" }) } });
    await expect(handler()).rejects.toThrow("owner/name");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(s3).not.toHaveBeenCalled();
  });

  it("reads each metadata key once across pages and resolves the latest matching issue and PR tasks", async () => {
    process.env.MONITORED_REPOS = "org/repo, org/repo,org/empty";
    const failed = "agent:failed", waiting = "agent:waiting";
    const issue = { ...item(1, [failed]), body: "Blocked by #20" };
    const both = item(2, [waiting, failed], true);
    const waitingPR = item(3, [waiting], true);
    const removed = item(4, [waiting], true);
    const closed = item(5, [waiting], true);
    const waitingIssue = item(6, [waiting]);
    const details = new Map([both, waitingPR, removed, closed].map(pr => [
      pr.number, { ...pr, state: pr.number === 5 ? "closed" : "open",
        labels: pr.number === 4 ? [] : pr.labels, body: pr.number === 2 ? "Fixes #1" : null,
        head: { sha: `sha-${pr.number}` }, mergeable: null },
    ]));
    fetchMock.mockImplementation(async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === "/repos/org/empty/issues") return respond(searchParams.get("labels") === waiting ? [waitingIssue] : []);
      if (pathname === "/repos/org/repo/issues") {
        return respond(searchParams.get("labels") === failed ? [issue, both] : [both, waitingPR, removed, closed, waitingIssue]);
      }
      const pr = pathname.match(/^\/repos\/org\/repo\/pulls\/(\d+)$/);
      if (pr) return respond(details.get(Number(pr[1])));
      if (pathname.match(/\/commits\/sha-[23]\/check-runs$/)) return respond({ check_runs: [
        { status: "completed", conclusion: "failure", name: "CI" }, { status: "in_progress" },
        { status: "completed", conclusion: "success" },
      ] });
      throw new Error(`Unexpected GitHub request ${url}`);
    });

    const tasks = [
      task("older", 1, "failed", "2026-11-01"),
      task("failed-pr", 2, "failed", "2026-11-01"),
      task("waiting-pr", 3, "waiting", "2026-11-02"),
      task("winner", 1, "failed", "2026-11-03", "x".repeat(201)),
      task("wrong-status", 2, "waiting", "2026-11-04"),
      task("tied", 1, "failed", "2026-11-03"),
    ];
    const key = (id: string) => `tasks/org/repo/${id}/metadata.json`;
    const pages = [[key("older"), key("failed-pr"), key("waiting-pr"), "tasks/org/repo/output.txt"],
      [key("winner"), key("wrong-status"), key("tied"), key("missing")]];
    s3.mockImplementation(async command => {
      if (command instanceof ListObjectsV2Command) {
        expect(command.input.Prefix).toBe("tasks/org/repo/");
        expect(command.input.MaxKeys).toBe(1000);
        const page = command.input.ContinuationToken === "next" ? 1 : 0;
        return { Contents: pages[page].map(Key => ({ Key })), NextContinuationToken: page ? undefined : "next" };
      }
      if (command instanceof GetObjectCommand) {
        const record = tasks.find(t => key(t.task_id) === command.input.Key);
        if (!record) throw new Error("NoSuchKey");
        return { Body: { transformToString: async () => JSON.stringify(record) } };
      }
      if (command instanceof PutObjectCommand) return {};
      throw new Error("Unexpected S3 command");
    });
    await handler();
    const repos = snapshot().repos;
    expect(repos["org/empty"].summary).toEqual({ total_failed: 0, total_waiting: 1 });
    const repo = repos["org/repo"];
    expect(repo.summary).toEqual({ total_failed: 1, total_waiting: 1 });
    expect(repo.issues).toEqual([expect.objectContaining({
      number: 1, last_failure_task_id: "winner", error_category: "winner", last_error_excerpt: "x".repeat(200),
    })]);
    expect(repo.pull_requests.map(pr => [pr.number, pr.last_failure_task_id])).toEqual([[2, "failed-pr"], [3, "waiting-pr"]]);
    expect(repo.pull_requests[0].check_runs_summary).toEqual({ total: 3, failed: 1, pending: 1, passed: 1, failed_checks: ["CI"] });
    expect(repo.cross_references.map(ref => [ref.type, ref.from.issue_number, ref.to.issue_number])).toEqual([
      ["blocked_by", 1, 20], ["fixes", 2, 1],
    ]);
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.filter(url => url.includes("/pulls/2"))).toHaveLength(1);
    expect(urls.filter(url => url.includes("/check-runs"))).toHaveLength(2);
    const reads = s3.mock.calls.map(([c]) => c).filter(c => c instanceof GetObjectCommand).map(c => c.input.Key);
    expect(reads).toEqual([...tasks.map(t => key(t.task_id)), key("missing")]);
    expect(readCounts()).toMatchObject({ listAttempted: 2, listSucceeded: 2, getAttempted: 7, getSucceeded: 6 });
  });

  it("collects waiting issues after ten full GitHub pages and skips S3 reads for summary-only issues", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const params = new URL(url).searchParams;
      if (params.get("labels") === "agent:failed") return respond([]);
      const page = Number(params.get("page"));
      return respond(Array.from({ length: page <= 10 ? 100 : 1 }, (_, index) =>
        item((page - 1) * 100 + index, ["agent:waiting"])));
    });
    await handler();
    expect(snapshot().repos["org/repo"].summary).toEqual({ total_failed: 0, total_waiting: 1001 });
    expect(readCounts()).toMatchObject({ listAttempted: 0, listSucceeded: 0, getAttempted: 0, getSucceeded: 0 });
  });

  it("retains candidates with unknown metadata if a later S3 page fails", async () => {
    fetchMock.mockImplementation(async (url: string) => respond(new URL(url).searchParams.get("labels") === "agent:failed"
      ? [item(1, ["agent:failed"])] : []));
    s3.mockImplementation(async command => {
      if (command instanceof ListObjectsV2Command) {
        if (command.input.ContinuationToken) throw new Error("List failed");
        return { Contents: [{ Key: "tasks/org/repo/first/metadata.json" }], NextContinuationToken: "next" };
      }
      if (command instanceof GetObjectCommand) return { Body: { transformToString: async () =>
        JSON.stringify(task("incomplete", 1, "failed", "2026-11-01")) } };
      return {};
    });
    await handler();
    expect(snapshot().repos["org/repo"].issues[0]).toMatchObject({
      number: 1, last_failure_task_id: null, last_error_excerpt: null, error_category: null,
    });
    expect(readCounts()).toMatchObject({ listAttempted: 2, listSucceeded: 1, getAttempted: 1, getSucceeded: 1 });
  });
});
