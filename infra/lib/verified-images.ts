import * as cdk from "aws-cdk-lib";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import * as path from "path";

export function verifiedImages(
  stack: cdk.Stack, repository: ecr.Repository, review: ecr.Repository,
  network: { cluster: string, subnets: string[], securityGroup: string, publicIp: string },
) {
  const verifier = new NodejsFunction(stack, "ReleaseVerifier", {
    entry: path.join(__dirname, "release-probe.ts"),
    runtime: lambda.Runtime.NODEJS_22_X, timeout: cdk.Duration.minutes(9),
    bundling: { minify: true, externalModules: [] },
  });
  const probes = [];
  const images = {} as Record<"worker" | "review", ecs.ContainerImage>;
  for (const role of ["worker", "review"] as const) {
    const worker = role === "worker";
    const parameter = new cdk.CfnParameter(stack, worker ? "WorkerDigest" : "ReviewDigest", {
      type: "String", allowedPattern: "^[0-9a-f]{64}$",
      description: "Validated ECR image digest, without the sha256 prefix",
    });
    const digest = `sha256:${parameter.valueAsString}`;
    const image = ecs.ContainerImage.fromEcrRepository(worker ? repository : review, digest);
    images[role] = image;
    // Fresh task role, no production secrets, S3 permissions or model work.
    const definition = new ecs.FargateTaskDefinition(stack, `${role}Probe`, {
      cpu: 1024, memoryLimitMiB: 2048,
    });
    definition.addContainer("probe", {
      image, entryPoint: ["timeout", "90", "bash", "-ec"],
      command: [worker
        ? "bash -n /entrypoint.sh; source /lib/common.sh; source /lib/feedback.sh; node --check /lib/checks.mjs; configure_codex_openrouter task; check_codex_task_sandbox"
        : "bash -n /review-entrypoint.sh; source /lib/common.sh; configure_codex_openrouter review; codex --version; jq -e . /lib/review-findings.schema.json >/dev/null"],
    });
    definition.grantRun(verifier);
    probes.push({ definition: definition.taskDefinitionArn, digest, role });
  }
  verifier.addToRolePolicy(new iam.PolicyStatement({
    actions: ["ecs:DescribeTasks"],
    resources: [stack.formatArn({
      service: "ecs", resource: "task", resourceName: "github-agent/*",
      arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
    })],
  }));
  const provider = new cdk.custom_resources.Provider(stack, "ReleaseProvider", {
    onEventHandler: verifier,
  });
  const gate = new cdk.CustomResource(stack, "VerifiedImagePair", {
    serviceToken: provider.serviceToken,
    properties: { ...network, probes },
  });
  return { ...images, gate };
}
