import crypto from 'node:crypto';

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .sort()
        .map((key) => [key, canonicalize(value[key])])
    );
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  return value;
}

export function computeCanonicalScriptChecksum(editedConfig = {}, approvedPropertyFacts = []) {
  const canonicalPayload = {
    editedConfig: canonicalize(editedConfig || {}),
    approvedPropertyFacts: canonicalize((Array.isArray(approvedPropertyFacts) ? approvedPropertyFacts : []).map((f) => ({
      itemId: String(f.itemId || ''),
      category: String(f.category || ''),
      title: String(f.title || ''),
      claim: String(f.claim || '')
    })))
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonicalPayload), 'utf8').digest('hex').slice(0, 16);
}
