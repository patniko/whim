const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateAuditResult } = require('./audit-dependencies');

const lockfile = {
  packages: {
    'node_modules/runtime-lib': { version: '1.0.0' },
    'node_modules/optional-lib': { version: '1.0.0', optional: true },
    'node_modules/build-tool': { version: '1.0.0', dev: true },
    'node_modules/build-tool/node_modules/runtime-lib': { version: '0.9.0', dev: true },
    'node_modules/electron': { version: '45.0.0', dev: true },
  },
};

function advisory(id, severity = 'high') {
  return { severity, title: `Problem ${id}`, url: `https://github.com/advisories/${id}` };
}

function auditResult(vulnerabilities, status = 1) {
  return {
    status,
    stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities, metadata: { vulnerabilities: {} } }),
  };
}

test('blocks any advisory in a shipped package, whatever its severity', () => {
  const { blocked } = evaluateAuditResult(auditResult({
    'runtime-lib': { via: [advisory('GHSA-1', 'low')], nodes: ['node_modules/runtime-lib'] },
    'optional-lib': { via: [advisory('GHSA-2')], nodes: ['node_modules/optional-lib'] },
  }), lockfile);
  assert.deepEqual(blocked.map(({ id }) => id), ['GHSA-1', 'GHSA-2']);
});

test('reports build-only packages without blocking', () => {
  const { blocked, buildOnly } = evaluateAuditResult(auditResult({
    'build-tool': { via: ['runtime-lib'], nodes: ['node_modules/build-tool'] },
    'runtime-lib': { via: [advisory('GHSA-1')], nodes: ['node_modules/build-tool/node_modules/runtime-lib'] },
  }), lockfile);
  assert.deepEqual(blocked, []);
  assert.deepEqual(buildOnly.map(({ id }) => id), ['GHSA-1']);
});

test('treats Electron as shipped although it is a dev dependency', () => {
  const { blocked } = evaluateAuditResult(auditResult({
    electron: { via: [advisory('GHSA-1')], nodes: ['node_modules/electron'] },
  }), lockfile);
  assert.equal(blocked.length, 1);
});

test('accepts only the exact advisory, not others in the same package', () => {
  const { blocked, accepted } = evaluateAuditResult(auditResult({
    'runtime-lib': { via: [advisory('GHSA-1'), advisory('GHSA-2')], nodes: ['node_modules/runtime-lib'] },
  }), lockfile, { 'GHSA-1': 'unreachable' });
  assert.deepEqual(accepted.map(({ id }) => id), ['GHSA-1']);
  assert.deepEqual(blocked.map(({ id }) => id), ['GHSA-2']);
});

test('rejects registry errors, invalid JSON, unknown packages and tool failures', () => {
  assert.throws(
    () => evaluateAuditResult({ status: 1, stdout: JSON.stringify({ error: { summary: 'registry unavailable' } }) }, lockfile),
    /operational error/,
  );
  assert.throws(() => evaluateAuditResult({ status: 1, stdout: 'not json' }, lockfile), /invalid JSON/);
  assert.throws(() => evaluateAuditResult({ status: 2, stdout: '{}' }, lockfile), /failed to run/);
  assert.throws(() => evaluateAuditResult(auditResult({}), lockfile), /without reporting/);
  assert.throws(
    () => evaluateAuditResult(auditResult({ ghost: { via: [advisory('GHSA-1')], nodes: ['node_modules/ghost'] } }), lockfile),
    /not in package-lock.json/,
  );
});
