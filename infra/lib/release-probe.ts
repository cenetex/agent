import {
  DescribeTasksCommand, ECSClient, RunTaskCommand, waitUntilTasksStopped,
} from "@aws-sdk/client-ecs";

interface Probe {
  definition: string;
  digest: string;
  role: string;
}

interface Release {
  cluster: string;
  subnets: string[];
  securityGroup: string;
  publicIp: "ENABLED" | "DISABLED";
  probes: Probe[];
}

export async function verifyPair(
  release: Release,
  ecs = new ECSClient({}),
  wait = waitUntilTasksStopped,
) {
  if (release.probes.length !== 2 || release.probes.map(p => p.role).sort().join() !== "review,worker") {
    throw new Error("Both image probes are required");
  }
  const { cluster, subnets, securityGroup, publicIp } = release;
  const tasks = await Promise.all(release.probes.map(async probe => {
    const launched = await ecs.send(new RunTaskCommand({
      cluster, taskDefinition: probe.definition, count: 1, launchType: "FARGATE",
      networkConfiguration: { awsvpcConfiguration: {
        subnets, securityGroups: [securityGroup], assignPublicIp: publicIp,
      }},
    }));
    const arn = launched.tasks?.[0]?.taskArn;
    if (launched.failures?.length || !arn) throw new Error(`${probe.role} probe failed to launch`);
    return arn;
  }));
  const input = { cluster, tasks };
  await wait({ client: ecs, maxWaitTime: 420, minDelay: 5, maxDelay: 15 }, input);
  const finished = await ecs.send(new DescribeTasksCommand(input));
  for (const [i, probe] of release.probes.entries()) {
    const task = finished.tasks?.find(t => t.taskArn === tasks[i]);
    const container = task?.containers?.[0];
    if (task?.lastStatus !== "STOPPED" || task.taskDefinitionArn !== probe.definition ||
        container?.exitCode !== 0 || container.imageDigest !== probe.digest) {
      throw new Error(`${probe.role} probe did not complete on the expected image`);
    }
  }
}

export async function handler(event: { RequestType: string, ResourceProperties: Release }) {
  if (event.RequestType !== "Delete") await verifyPair(event.ResourceProperties);
  return { PhysicalResourceId: "agent-image-pair" };
}
