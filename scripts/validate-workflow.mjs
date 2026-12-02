import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const workflows = [
  { file: 'workflows/M2W-Realty-Sarvam-Call-Analysis.json', minNodes: 4 },
  { file: 'workflows/M2W-Realty-Lead-Followup.json', minNodes: 3 },
  { file: 'workflows/M2W-Realty-Site-Visit-Request.json', minNodes: 3 },
  { file: 'workflows/M2W-Realty-Campaign-Analytics.json', minNodes: 3 }
];

for (const wf of workflows) {
  const parsed = JSON.parse(readFileSync(wf.file, 'utf8'));
  assert.ok(parsed.name && Array.isArray(parsed.nodes), `${wf.file}: invalid n8n workflow structure`);
  assert.ok(parsed.nodes.length >= wf.minNodes, `${wf.file}: expected at least ${wf.minNodes} nodes`);
  assert.ok(parsed.connections && typeof parsed.connections === 'object', `${wf.file}: missing connections`);
  console.log(`Workflow OK: ${parsed.name} (${parsed.nodes.length} nodes)`);
}
