import assert from 'node:assert/strict';
import fs from 'node:fs';
const template = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const resources = template.Resources;
const entries = Object.entries(resources);
const [originId, bucket] = entries.find(([id, value]) => id.startsWith('WorkflowOriginBucket') && value.Type === 'AWS::S3::Bucket') ?? [];
assert.ok(originId, 'origin bucket missing');
assert.equal(bucket.Properties.VersioningConfiguration.Status, 'Enabled');
assert.equal(bucket.DeletionPolicy, 'Retain');
assert.equal(bucket.UpdateReplacePolicy, 'Retain');
assert.ok(bucket.Properties.LifecycleConfiguration.Rules.every(rule => rule.ExpirationInDays === undefined && rule.NoncurrentVersionExpiration === undefined));
const [, policy] = entries.find(([, value]) => value.Type === 'AWS::S3::BucketPolicy' && value.Properties.Bucket.Ref === originId) ?? [];
assert.ok(policy, 'origin bucket policy missing');
assert.equal(policy.DeletionPolicy, 'Retain');
assert.equal(policy.UpdateReplacePolicy, 'Retain');
const statements = policy.Properties.PolicyDocument.Statement;
const actions = statement => [statement.Action].flat();
assert.ok(statements.some(s => s.Effect === 'Deny' && actions(s).includes('s3:PutObject') && s.Condition?.StringNotEquals?.['s3:if-none-match'] === '*'));
assert.ok(statements.some(s => s.Effect === 'Deny' && actions(s).includes('s3:DeleteObject') && actions(s).includes('s3:DeleteObjectVersion')));
const grants = entries.filter(([, value]) => value.Type === 'AWS::IAM::Policy').flatMap(([id, value]) => value.Properties.PolicyDocument.Statement.filter(s => s.Effect === 'Allow' && JSON.stringify(s.Resource).includes(originId)).map(s => ({ id, actions: actions(s) })));
const writes = grants.filter(g => g.actions.some(a => a.startsWith('s3:Put') || a.includes('Delete') || a === 's3:*'));
assert.equal(writes.length, 1, 'only broker task should have origin write access');
assert.ok(writes[0].id.startsWith('TaskRole'), 'wrong origin writer');
assert.ok(writes[0].actions.includes('s3:PutObject') && writes[0].actions.every(a => ['s3:GetObject','s3:PutObject'].includes(a)), 'origin writer has extra permissions');
for (const prefix of ['WebhookHandler','MergeTriageHandler','UnblockerDispatcher']) {
  assert.ok(grants.some(g => g.id.startsWith(prefix)), `missing origin read grant for ${prefix}`);
}
console.log('Durable origin bucket retention, conditional creation, and publisher-only write policy verified');
