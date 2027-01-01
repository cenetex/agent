export interface MergeGateInput {
  repo: string;
  prNumber: number;
  expectedHead: string | null;
  issueNumber?: number;
  workerReport?: boolean;
  publisherAppId?: number;
  origin?: unknown;
  publicationLane?: "broker" | "maintenance";
}
export interface MergeGateResult {
  allowed: boolean;
  receiptVerified?: boolean;
  governed?: boolean;
  reason: string;
  head?: string;
  base?: string;
  policyDigest?: string | null;
  sourceDigest?: string;
  criteriaDigest?: string;
}
export function authorizeMerge(input: MergeGateInput, token: string): Promise<MergeGateResult>;
export function isGovernedRepo(repo: string): boolean;
