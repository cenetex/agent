import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { Resources: resources } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const gate = resources.VerifiedImagePair;
const probes = gate.Properties.probes;
assert.deepEqual(probes.map(p => p.role).sort(), ['review', 'worker']);
const tasks = Object.entries(resources).filter(([, r]) => r.Type === 'AWS::ECS::TaskDefinition');
assert.equal(tasks.length, 5);
for (const [id, task] of tasks) {
  const worker = !id.toLowerCase().startsWith('review');
  const digest = worker ? 'WorkerDigest' : 'ReviewDigest';
  const image = task.Properties.ContainerDefinitions[0].Image;
  assert.deepEqual(image['Fn::Join'][1].slice(-2), ['@sha256:', { Ref: digest }]);
  if (probes.some(probe => probe.definition.Ref === id)) {
    assert.equal(task.Properties.ContainerDefinitions[0].Name, 'probe');
  } else {
    assert.ok(task.DependsOn.includes('VerifiedImagePair'), id);
    assert.equal(task.UpdateReplacePolicy, 'Retain');
  }
}
