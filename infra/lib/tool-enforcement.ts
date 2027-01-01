/**
 * Tool enforcement at dispatch and execution boundaries.
 *
 * This module enforces that:
 * 1. Dispatch rejects a role whose requested tool is not in its role contract.
 * 2. The authorization check requires both packet membership and the permission
 *    of the actual operation, not just any permission for a mixed tool.
 * 3. Read-only roles cannot authorize write operations.
 * 4. Decisions emit authorization evidence, never fabricated execution receipts.
 *
 * This is a policy check, NOT a tool executor. The trusted worker/broker still
 * owns token/lease checks, target/branch/path scoping, safe argument handling,
 * actual execution, and observation of effects. The packet is supplied by that
 * trusted caller, not by the requesting agent.
 */
import type { ResolvedRole, MutationPolicy } from "./role-contracts";

/** Stable mutation level for a tool. */
export type MutationLevel = "read" | "write";

/** Tool categories subject to read-only restrictions. */
export type ToolCategory =
  | "read"
  | "write"
  | "push"
  | "merge"
  | "label"
  | "credit"
  | "deployment"
  | "filesystem";

/** A single tool in the central tool catalog. */
export interface ToolDefinition {
  /** Stable tool name (e.g. "git", "github-api"). */
  name: string;
  /** Stable tool version. */
  version: string;
  /** Input schema (JSON-schema-style object). */
  input_schema: Record<string, unknown>;
  /** Output schema (JSON-schema-style object). */
  output_schema: Record<string, unknown>;
  /** Potential permissions at dispatch; the concrete operation may require a narrower one. */
  permissions: string[];
  /** Mutation level of this tool. */
  mutation_level: MutationLevel;
  /** Whether authorization decisions are recorded for this tool. */
  emits_evidence: true;
  /** Categories at dispatch; mixed-tool operations also have a mutation level. */
  categories: ToolCategory[];
}

/**
 * The central tool catalog — the parent-owned tool boundary.
 * Every tool that an agent may invoke must be declared here with stable
 * name, version, schemas, permissions, mutation level, and evidence policy.
 *
 * Catalog permissions are candidates for dispatch. Mixed tools are narrowed
 * to the actual operation at the authorization boundary.
 */
export const TOOL_CATALOG: Record<string, ToolDefinition> = {
  git: {
    name: "git",
    version: "2",
    input_schema: { type: "object", required: ["command"], properties: { command: { type: "string" }, args: { type: "array", items: { type: "string" } } } },
    output_schema: { type: "object", properties: { stdout: { type: "string" }, exit_code: { type: "number" } } },
    permissions: ["repo:write"],
    mutation_level: "write",
    emits_evidence: true,
    categories: ["read", "write", "push"],
  },
  "github-api": {
    name: "github-api",
    version: "2",
    input_schema: { type: "object", required: ["method", "path"], properties: { method: { type: "string" }, path: { type: "string" }, body: { type: "object" } } },
    output_schema: { type: "object", properties: { status: { type: "number" }, body: { type: "object" } } },
    permissions: ["repo:read", "issues:read", "issues:write"],
    mutation_level: "write",
    emits_evidence: true,
    categories: ["read"],
  },
  filesystem: {
    name: "filesystem",
    version: "2",
    input_schema: { type: "object", required: ["path"], properties: { path: { type: "string" }, content: { type: "string" } } },
    output_schema: { type: "object", properties: { bytes_written: { type: "number" } } },
    permissions: ["fs:read", "fs:write"],
    mutation_level: "write",
    emits_evidence: true,
    categories: ["read", "filesystem"],
  },
  "github-label": {
    name: "github-label",
    version: "2",
    input_schema: { type: "object", required: ["labels"], properties: { labels: { type: "array", items: { type: "string" } } } },
    output_schema: { type: "object", properties: { applied: { type: "boolean" } } },
    permissions: ["issues:write"],
    mutation_level: "write",
    emits_evidence: true,
    categories: ["label", "write"],
  },
  "github-merge": {
    name: "github-merge",
    version: "2",
    input_schema: { type: "object", required: ["pr_number"], properties: { pr_number: { type: "number" } } },
    output_schema: { type: "object", properties: { merged: { type: "boolean" } } },
    permissions: ["repo:write"],
    mutation_level: "write",
    emits_evidence: true,
    categories: ["merge", "write"],
  },
  "github-push": {
    name: "github-push",
    version: "2",
    input_schema: { type: "object", required: ["branch"], properties: { branch: { type: "string" } } },
    output_schema: { type: "object", properties: { pushed: { type: "boolean" } } },
    permissions: ["repo:write"],
    mutation_level: "write",
    emits_evidence: true,
    categories: ["push", "write"],
  },
  "github-deploy": {
    name: "github-deploy",
    version: "2",
    input_schema: { type: "object", required: ["environment"], properties: { environment: { type: "string" } } },
    output_schema: { type: "object", properties: { deployed: { type: "boolean" } } },
    permissions: ["deploy:write"],
    mutation_level: "write",
    emits_evidence: true,
    categories: ["deployment", "write"],
  },
  "credit-charge": {
    name: "credit-charge",
    version: "2",
    input_schema: { type: "object", required: ["amount"], properties: { amount: { type: "number" } } },
    output_schema: { type: "object", properties: { charged: { type: "boolean" } } },
    permissions: ["credits:write"],
    mutation_level: "write",
    emits_evidence: true,
    categories: ["credit", "write"],
  },
  // --- Operator read-only inspection tools ---
  "logs.describe": {
    name: "logs.describe",
    version: "2",
    input_schema: { type: "object", properties: { log_group_name: { type: "string" }, log_stream_prefix: { type: "string" } } },
    output_schema: { type: "object", properties: { log_groups: { type: "array" } } },
    permissions: ["logs:read"],
    mutation_level: "read",
    emits_evidence: true,
    categories: ["read"],
  },
  "logs.search": {
    name: "logs.search",
    version: "2",
    input_schema: { type: "object", required: ["log_group_name"], properties: { log_group_name: { type: "string" }, filter_pattern: { type: "string" }, start_time: { type: "string" }, end_time: { type: "string" } } },
    output_schema: { type: "object", properties: { events: { type: "array" } } },
    permissions: ["logs:read"],
    mutation_level: "read",
    emits_evidence: true,
    categories: ["read"],
  },
  "logs.read": {
    name: "logs.read",
    version: "2",
    input_schema: { type: "object", required: ["log_group_name", "log_stream_name"], properties: { log_group_name: { type: "string" }, log_stream_name: { type: "string" }, start_time: { type: "string" }, end_time: { type: "string" } } },
    output_schema: { type: "object", properties: { events: { type: "array" } } },
    permissions: ["logs:read"],
    mutation_level: "read",
    emits_evidence: true,
    categories: ["read"],
  },
  "ecs.list_tasks": {
    name: "ecs.list_tasks",
    version: "2",
    input_schema: { type: "object", required: ["cluster"], properties: { cluster: { type: "string" }, desired_status: { type: "string" } } },
    output_schema: { type: "object", properties: { task_arns: { type: "array" } } },
    permissions: ["ecs:read"],
    mutation_level: "read",
    emits_evidence: true,
    categories: ["read"],
  },
  "ecs.describe_task": {
    name: "ecs.describe_task",
    version: "2",
    input_schema: { type: "object", required: ["cluster", "task_arn"], properties: { cluster: { type: "string" }, task_arn: { type: "string" } } },
    output_schema: { type: "object", properties: { task: { type: "object" } } },
    permissions: ["ecs:read"],
    mutation_level: "read",
    emits_evidence: true,
    categories: ["read"],
  },
  "s3.list_task_artifacts": {
    name: "s3.list_task_artifacts",
    version: "2",
    input_schema: { type: "object", required: ["bucket"], properties: { bucket: { type: "string" }, prefix: { type: "string" } } },
    output_schema: { type: "object", properties: { keys: { type: "array" } } },
    permissions: ["s3:read"],
    mutation_level: "read",
    emits_evidence: true,
    categories: ["read"],
  },
  "s3.read_task_metadata": {
    name: "s3.read_task_metadata",
    version: "2",
    input_schema: { type: "object", required: ["bucket", "key"], properties: { bucket: { type: "string" }, key: { type: "string" } } },
    output_schema: { type: "object", properties: { metadata: { type: "object" } } },
    permissions: ["s3:read"],
    mutation_level: "read",
    emits_evidence: true,
    categories: ["read"],
  },
  "github.read_issue": {
    name: "github.read_issue",
    version: "2",
    input_schema: { type: "object", required: ["repo", "issue_number"], properties: { repo: { type: "string" }, issue_number: { type: "number" } } },
    output_schema: { type: "object", properties: { issue: { type: "object" } } },
    permissions: ["repo:read", "issues:read"],
    mutation_level: "read",
    emits_evidence: true,
    categories: ["read"],
  },
  "github.read_comments": {
    name: "github.read_comments",
    version: "2",
    input_schema: { type: "object", required: ["repo", "issue_number"], properties: { repo: { type: "string" }, issue_number: { type: "number" } } },
    output_schema: { type: "object", properties: { comments: { type: "array" } } },
    permissions: ["repo:read", "issues:read"],
    mutation_level: "read",
    emits_evidence: true,
    categories: ["read"],
  },
};

/** Categories blocked for read-only roles. */
export const READ_ONLY_BLOCKED_CATEGORIES: ToolCategory[] = [
  "write",
  "push",
  "merge",
  "label",
  "credit",
  "deployment",
];

/** Evidence record emitted for every tool call. */
export interface ToolCallEvidence {
  /** Task ID. */
  task_id: string;
  /** Tool name. */
  tool_name: string;
  /** Permission checked. */
  permission: string;
  /** Timestamp (ISO 8601). */
  timestamp: string;
  /** This is an authorization decision, never an execution outcome. */
  phase: "dispatch" | "authorization";
  /** Result state: "allowed" or "denied". */
  result_state: "allowed" | "denied";
  /** No tool has run; only the executor may produce an execution artifact. */
  artifact: null;
}

/** Result of a tool call attempt — records both allowed and denied calls. */
export interface ToolCallResult {
  /** Task ID associated with the call. */
  task_id: string;
  /** Tool name invoked. */
  tool_name: string;
  /** Permission(s) checked for this call. */
  permission: string;
  /** Timestamp of the call (ISO 8601). */
  timestamp: string;
  /** Whether the call was allowed or denied. */
  result_state: "allowed" | "denied";
  /** Human-readable reason for the decision. */
  reason: string;
  /** An authorization decision cannot return an execution artifact. */
  artifact: null;
  /** Evidence record — always present, even for denied calls. */
  evidence: ToolCallEvidence;
}

/**
 * The capability packet used at execution boundary.
 * Derived from the existing ResolvedRole (single source of truth) —
 * does not introduce a second permission system.
 */
export interface CapabilityPacket {
  /** Task ID this packet is scoped to. */
  task_id: string;
  /** Role name. */
  role: string;
  /** Mutation policy of the role. */
  mutation_policy: MutationPolicy;
  /** Tool names available to this role (from ResolvedRole). */
  tools: string[];
  /** Permissions available to this role (from ResolvedRole). */
  permissions: string[];
}

/** Discriminated error type for tool enforcement failures. */
export class ToolEnforcementError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "ToolEnforcementError";
    this.code = code;
  }
}

/**
 * Build a capability packet from an existing ResolvedRole.
 * This is the bridge between the role contract and the execution boundary.
 */
export function buildCapabilityPacket(
  taskId: string,
  resolvedRole: ResolvedRole
): CapabilityPacket {
  return {
    task_id: taskId,
    role: resolvedRole.role,
    mutation_policy: resolvedRole.mutation_policy,
    tools: [...resolvedRole.tools],
    permissions: [...resolvedRole.permissions],
  };
}

/** The full result of a dispatch-time tool check. */
export interface DispatchCheckResult {
  allowed: boolean;
  tool_definition: ToolDefinition | null;
  reason: string;
  evidence: ToolCallEvidence;
}

/**
 * Resolve a tool definition from the catalog, ensuring the tool exists.
 */
export function getToolDefinition(toolName: string): ToolDefinition {
  const def = TOOL_CATALOG[toolName];
  if (!Object.hasOwn(TOOL_CATALOG, toolName) || !def) {
    throw new ToolEnforcementError(
      `Unknown tool: "${toolName}" is not in the tool catalog`,
      "unknown_tool"
    );
  }
  return def;
}

/**
 * Dispatch-time check: reject a role whose requested tool is not in its role contract.
 * Throws if the tool is not available to the role.
 *
 * @param resolvedRole The resolved role contract.
 * @param toolName The tool the role is requesting.
 * @returns The tool definition if the tool is in the role's contract.
 */
export function assertToolInRoleContract(
  resolvedRole: ResolvedRole,
  toolName: string
): ToolDefinition {
  if (!resolvedRole.tools.includes(toolName)) {
    throw new ToolEnforcementError(
      `Dispatch rejected: tool "${toolName}" is not in role contract for role "${resolvedRole.role}". ` +
        `Available tools: ${resolvedRole.tools.join(", ")}`,
      "tool_not_in_contract"
    );
  }
  return getToolDefinition(toolName);
}

/**
 * Packet-level check: reject an unlisted tool or absent catalog permission in
 * the task capability packet.
 *
 * A tool declares the set of permissions that can grant access. The role
 * must hold at least one of them. If the role holds none, the call is
 * rejected — the required permission is absent from the capability packet.
 *
 * @param packet The capability packet for this task.
 * @param toolName The tool being invoked.
 * @returns The tool definition if membership and a catalog permission are satisfied.
 *          This alone does not authorize a concrete mixed-tool operation.
 */
export function assertPermissionsInCapabilityPacket(
  packet: CapabilityPacket,
  toolName: string
): ToolDefinition {
  const toolDef = getToolDefinition(toolName);
  if (!packet.tools.includes(toolName)) {
    throw new ToolEnforcementError(
      `Execution rejected: tool "${toolName}" is not in the capability packet; no permission to use it`,
      "tool_not_in_packet"
    );
  }
  const hasPermission = toolDef.permissions.some((p) =>
    packet.permissions.includes(p)
  );
  if (!hasPermission) {
    throw new ToolEnforcementError(
      `Execution rejected: tool "${toolName}" requires permission(s) [${toolDef.permissions.join(", ")}] ` +
        `which are all absent from the capability packet for role "${packet.role}" ` +
        `(packet permissions: ${packet.permissions.join(", ")})`,
      "permission_absent"
    );
  }
  return toolDef;
}

/**
 * Read-only enforcement: read-only roles cannot call write, push, merge,
 * label, credit, or deployment tools.
 *
 * A tool is blocked for read-only roles if it has ANY blocked category.
 * Mixed tools remain eligible for read-only dispatch, but authorization
 * additionally rejects their concrete write operations.
 *
 * @throws if a read-only role attempts a blocked tool.
 */
export function assertReadOnlyNotViolated(
  packet: CapabilityPacket,
  toolName: string
): void {
  if (!["read-only", "branch-write", "external-write"].includes(packet.mutation_policy)) {
    throw new ToolEnforcementError("Unknown mutation policy in capability packet", "unknown_policy");
  }
  if (packet.mutation_policy !== "read-only") {
    return;
  }
  const toolDef = getToolDefinition(toolName);
  const blocked = toolDef.categories.filter((c) =>
    READ_ONLY_BLOCKED_CATEGORIES.includes(c)
  );
  if (blocked.length > 0) {
    throw new ToolEnforcementError(
      `read-only role "${packet.role}" lacks permission for tool "${toolName}" ` +
        `(blocked categories: ${blocked.join(", ")})`,
      "read_only_violation"
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function malformed(toolName: string, reason: string): never {
  throw new ToolEnforcementError(
    "Malformed input for tool \"" + toolName + "\": " + reason,
    "malformed_input"
  );
}

/** Reject missing, unexpected or malformed fields before classifying an operation. */
export function validateToolInput(toolName: string, input: unknown): void {
  if (!isRecord(input)) malformed(toolName, "expected an object");
  const schema = getToolDefinition(toolName).input_schema;
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = (schema.required ?? []) as string[];
  for (const key of required) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !("value" in descriptor) || descriptor.value === undefined) {
      malformed(toolName, 'field "' + key + '" is required');
    }
  }
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !Object.hasOwn(props, key)) {
      malformed(toolName, "unexpected field " + String(key));
    }
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !("value" in descriptor)) malformed(toolName, "accessor field " + key);
    const value = descriptor.value;
    const type = props[key].type;
    if (type === "string" && (typeof value !== "string" || (required.includes(key) && value.trim() === ""))) {
      malformed(toolName, 'field "' + key + '" must be a string' + (required.includes(key) ? " (nonempty)" : ""));
    }
    if (type === "number" && (typeof value !== "number" || !Number.isFinite(value))) {
      malformed(toolName, 'field "' + key + '" must be a number (finite)');
    }
    if (type === "array") {
      if (!Array.isArray(value)) malformed(toolName, 'field "' + key + '" must be an array');
      if ((props[key].items as { type?: string } | undefined)?.type === "string") {
        for (const element of value) {
          if (typeof element !== "string") malformed(toolName, 'field "' + key + '" must contain only strings');
        }
      }
    }
    if (type === "object" && !isRecord(value)) malformed(toolName, 'field "' + key + '" must be an object');
  }
}

interface ToolOperation {
  permissions: string[];
  mutation_level: MutationLevel;
}

/** Exact concrete permission check for mixed tools. Unknown operations fail closed. */
function resolveOperation(tool: ToolDefinition, input: Record<string, unknown>): ToolOperation {
  const read = (permissions: string[]): ToolOperation => ({ permissions, mutation_level: "read" });
  const write = (permissions: string[]): ToolOperation => ({ permissions, mutation_level: "write" });
  const unsupported = (reason: string): never => {
    throw new ToolEnforcementError(tool.name + ": unsupported operation (" + reason + ")", "unsupported_operation");
  };
  if (tool.name === "filesystem") {
    // Presence, not truthiness: writing an empty string is still a mutation.
    return Object.hasOwn(input, "content") ? write(["fs:write"]) : read(["fs:read"]);
  }
  if (tool.name === "github-api") {
    const method = input.method;
    const path = input.path as string;
    if (!path.startsWith("/") || path.startsWith("//") || /[\\\x00-\x20#]/.test(path)) {
      return unsupported("expected an API-relative path");
    }
    const repo = "/repos/[A-Za-z0-9_-][A-Za-z0-9_.-]*/[A-Za-z0-9_-][A-Za-z0-9_.-]*";
    const issues = repo + "/issues";
    const number = "[1-9][0-9]*";
    if (method === "GET" || method === "HEAD") {
      if (Object.hasOwn(input, "body")) return unsupported("read methods cannot have a body");
      const pathname = path.split("?", 1)[0];
      // Do not canonicalize unknown paths into permission classes. Only
      // known API-relative routes with unambiguous segments may proceed.
      if (pathname.split("/").some((segment, index) => index > 0 &&
        (segment === "" || segment === "." || segment === ".." || !/^[A-Za-z0-9_.@-]+$/.test(segment)))) {
        return unsupported("ambiguous GitHub read path");
      }
      if (new RegExp("^" + issues + "(?:/" + number + "(?:/comments)?|/comments/" + number + ")?$").test(pathname)) {
        return read(["repo:read", "issues:read"]);
      }
      const repositoryReads = [
        "",
        "/pulls(?:/" + number + "(?:/files|/comments|/reviews|/commits)?|/comments/" + number + ")?",
        "/commits(?:/[A-Za-z0-9_.@-]+(?:/check-runs|/status|/statuses)?)?",
        "/branches(?:/[A-Za-z0-9_.@-]+)?",
        "/contents(?:/[A-Za-z0-9_.@-]+)*",
        "/git/(?:trees|blobs)/[A-Fa-f0-9]{40,64}",
      ];
      if (repositoryReads.some(route => new RegExp("^" + repo + route + "$").test(pathname))) {
        return read(["repo:read"]);
      }
      return unsupported("unclassified GitHub read");
    }
    // No generic mutation through GraphQL, refs, merge, deployments, labels,
    // or arbitrary REST endpoints. Only explicitly contracted issue/comment
    // creation and comment edits. The actual adapter must also scope the repo.
    const createIssue = method === "POST" && new RegExp("^" + issues + "$").test(path);
    const addComment = method === "POST" && new RegExp("^" + issues + "/" + number + "/comments$").test(path);
    const editComment = method === "PATCH" && new RegExp("^" + issues + "/comments/" + number + "$").test(path);
    if (!createIssue && !addComment && !editComment) return unsupported("unclassified GitHub mutation");
    const body = input.body;
    const permittedKeys = createIssue ? ["title", "body"] : ["body"];
    if (!isRecord(body) || Reflect.ownKeys(body).some(key => {
      if (typeof key !== "string" || !permittedKeys.includes(key)) return true;
      const descriptor = Object.getOwnPropertyDescriptor(body, key);
      return !descriptor || !("value" in descriptor) || typeof descriptor.value !== "string";
    })) return unsupported("invalid issue/comment body or additional mutation fields");
    const requiredKey = createIssue ? "title" : "body";
    if (!Object.hasOwn(body, requiredKey) || typeof body[requiredKey] !== "string" || !(body[requiredKey] as string).trim()) {
      return unsupported("missing issue/comment text");
    }
    return write(["issues:write"]);
  }
  if (tool.name === "git") {
    // Raw git is conservatively write-capable (flags, configuration, hooks).
    // Only local workflow commands may reach the broker. Remote commands and
    // aliases need their own trusted adapter/tool; this is not a git sandbox.
    const localCommands = ["status", "log", "diff", "show", "rev-parse", "ls-files", "add", "commit", "branch", "switch", "checkout", "restore"];
    if (typeof input.command !== "string" || !localCommands.includes(input.command)) {
      return unsupported("not a declared local git command");
    }
    return write(["repo:write"]);
  }
  return { permissions: tool.permissions, mutation_level: tool.mutation_level };
}

function assertOperationPermission(packet: CapabilityPacket, tool: ToolDefinition, operation: ToolOperation): string {
  if (packet.mutation_policy === "read-only" && operation.mutation_level === "write") {
    throw new ToolEnforcementError(
      'read-only role "' + packet.role + '" lacks permission for write operation on "' + tool.name + '"',
      "read_only_violation"
    );
  }
  const permitted = operation.permissions.filter(permission => packet.permissions.includes(permission));
  if (!permitted.length) {
    throw new ToolEnforcementError(
      'Execution rejected: tool "' + tool.name + '" requires operation permission(s) [' + operation.permissions.join(", ") + '] absent from the capability packet',
      "permission_absent"
    );
  }
  return permitted.join(",");
}

/**
 * Emit an authorization evidence record (no observed tool effects).
 * Always produces an evidence record — even for denied calls.
 */
export function emitToolCallEvidence(
  taskId: string,
  toolName: string,
  permission: string,
  resultState: "allowed" | "denied",
  phase: ToolCallEvidence["phase"],
  timestamp: string = new Date().toISOString()
): ToolCallEvidence {
  return {
    task_id: taskId,
    tool_name: toolName,
    permission,
    timestamp,
    result_state: resultState,
    phase,
    artifact: null,
  };
}

/**
 * Dispatch-time enforcement: checks that a role may request a given tool.
 * Combines contract membership, permission presence, and read-only checks.
 * Always emits an evidence record (allowed or denied).
 *
 * @param resolvedRole The resolved role contract.
 * @param taskId The task ID.
 * @param toolName The tool being requested.
 * @param timestamp Optional timestamp for deterministic tests.
 * @returns A DispatchCheckResult with the decision and evidence.
 */
export function checkDispatchTool(
  resolvedRole: ResolvedRole,
  taskId: string,
  toolName: string,
  timestamp: string = new Date().toISOString()
): DispatchCheckResult {
  try {
    assertToolInRoleContract(resolvedRole, toolName);
    const packet = buildCapabilityPacket(taskId, resolvedRole);
    assertPermissionsInCapabilityPacket(packet, toolName);
    assertReadOnlyNotViolated(packet, toolName);
    const toolDef = getToolDefinition(toolName);
    return {
      allowed: true,
      tool_definition: toolDef,
      reason: `Tool "${toolName}" is allowed for role "${resolvedRole.role}"`,
      evidence: emitToolCallEvidence(
        taskId,
        toolName,
        toolDef.permissions.join(","),
        "allowed",
        "dispatch",
        timestamp
      ),
    };
  } catch (err) {
    const reason =
      err instanceof ToolEnforcementError
        ? err.message
        : `Unexpected error: ${String(err)}`;
    return {
      allowed: false,
      tool_definition: null,
      reason,
      evidence: emitToolCallEvidence(
        taskId,
        toolName,
        "none",
        "denied",
        "dispatch",
        timestamp
      ),
    };
  }
}

/**
 * Authorization check: checks whether a tool call may execute
 * given the capability packet.
 * Combines permission check, read-only enforcement, and input validation.
 * Always emits an evidence record (allowed or denied).
 *
 * @param packet The capability packet for this task.
 * @param toolName The tool being called.
 * @param input The input to the tool call.
 * @param timestamp Optional timestamp for deterministic tests.
 * @returns A ToolCallResult with the decision, reason, and evidence.
 */
export function authorizeToolCall(
  packet: CapabilityPacket,
  toolName: string,
  input: unknown,
  timestamp: string = new Date().toISOString()
): ToolCallResult {
  const denied = (
    permission: string,
    reason: string
  ): ToolCallResult => ({
    task_id: packet.task_id,
    tool_name: toolName,
    permission,
    timestamp,
    result_state: "denied",
    reason,
    artifact: null,
    evidence: emitToolCallEvidence(
      packet.task_id,
      toolName,
      permission,
      "denied",
      "authorization",
      timestamp
    ),
  });

  // Read-only enforcement (checked before permission so read-only roles
  // always get a read-only-specific denial reason regardless of permissions)
  try {
    assertReadOnlyNotViolated(packet, toolName);
  } catch (err) {
    return denied(
      "none",
      err instanceof ToolEnforcementError
        ? err.message
        : `Unexpected error: ${String(err)}`
    );
  }

  // Permission check (also validates tool exists in catalog)
  let toolDef: ToolDefinition;
  try {
    toolDef = assertPermissionsInCapabilityPacket(packet, toolName);
  } catch (err) {
    return denied(
      "none",
      err instanceof ToolEnforcementError
        ? err.message
        : `Unexpected error: ${String(err)}`
    );
  }

  let permStr: string;
  try {
    validateToolInput(toolName, input);
    const operation = resolveOperation(toolDef, input as Record<string, unknown>);
    permStr = assertOperationPermission(packet, toolDef, operation);
  } catch (err) {
    return denied(
      "none",
      err instanceof ToolEnforcementError ? err.message : "Unexpected error: " + String(err)
    );
  }

  // Allowed means only that authorization passed, never that the tool ran.
  return {
    task_id: packet.task_id,
    tool_name: toolName,
    permission: permStr,
    timestamp,
    result_state: "allowed",
    reason: 'Tool "' + toolName + '" authorized for role "' + packet.role + '"; no execution performed',
    artifact: null,
    evidence: emitToolCallEvidence(packet.task_id, toolName, permStr, "allowed", "authorization", timestamp),
  };
}

/** @deprecated Use authorizeToolCall; this compatibility alias never executes tools. */
export const executeToolCall = authorizeToolCall;
