import { ECSClient, RunTaskCommand } from '@aws-sdk/client-ecs';
import { verifyPair } from '../lib/release-probe';
import { classifyCanary } from '../lib/canary-handler';

const release = {
  cluster: 'test', subnets: ['isolated'], securityGroup: 'sg', publicIp: 'DISABLED' as const,
  probes: [
    { role: 'worker', definition: 'worker:11', digest: 'sha256:aaa' },
    { role: 'review', definition: 'review:12', digest: 'sha256:bbb' },
  ],
};

function client(exit = 0, digest = 'sha256:bbb') {
  return { send: jest.fn(async command => {
    if (command instanceof RunTaskCommand) {
      expect(command.input.overrides).toBeUndefined();
      return { tasks: [{ taskArn: command.input.taskDefinition + '/task' }] };
    }
    return { tasks: release.probes.map((p, i) => ({
      taskArn: p.definition + '/task', lastStatus: 'STOPPED', taskDefinitionArn: p.definition,
      containers: [{ imageDigest: i === 1 ? digest : p.digest, exitCode: i === 1 ? exit : 0 }],
    })).reverse() };
  }) } as unknown as ECSClient;
}

test('a matched, completed pair passes independently of ECS response order', async () => {
  await expect(verifyPair(release, client(), jest.fn())).resolves.toBeUndefined();
});

test('an unhealthy or stale review image rejects the whole promotion', async () => {
  await expect(verifyPair(release, client(1), jest.fn())).rejects.toThrow('review probe');
  await expect(verifyPair(release, client(0, 'old'), jest.fn())).rejects.toThrow('review probe');
});

test('waiting confirms dispatch only', () => {
  expect(classifyCanary({ labels: ['agent:waiting'] })).toMatchObject({
    dispatched: true, completed: false,
  });
  expect(classifyCanary({ labels: ['agent:succeeded'] })).toMatchObject({
    dispatched: true, completed: true,
  });
});
