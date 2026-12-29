const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

/**
 * Fails when a package whim ships has a known vulnerability.
 *
 * Problems in build-only packages (electron-builder and what it pulls in) are
 * printed but don't fail: users never run that code, and its fixes tend to
 * arrive long after the advisory.
 */

/**
 * Advisories whim may ship with, as `GHSA id: reason it can't be reached`.
 * Listed by exact id so a new problem in the same package still fails.
 */
const ACCEPTED = {};

/** Installed as a dev dependency, but every user runs it. */
const SHIPPED_DEV_PACKAGES = new Set(['node_modules/electron']);

function isShipped(node, lockfile) {
  const entry = lockfile.packages[node];
  if (!entry) throw new Error(`npm audit reported ${node}, which is not in package-lock.json`);
  return !entry.dev || SHIPPED_DEV_PACKAGES.has(node);
}

function classifyReport(report, lockfile, accepted = ACCEPTED) {
  if (!report || typeof report !== 'object' || report.error) {
    throw new Error(`npm audit operational error: ${report?.error?.summary || report?.error?.message || 'invalid report'}`);
  }
  if (report.auditReportVersion !== 2 || !report.vulnerabilities || !report.metadata?.vulnerabilities) {
    throw new Error('npm audit returned an unsupported or incomplete JSON report');
  }

  const result = { blocked: [], accepted: [], buildOnly: [] };
  for (const record of Object.values(report.vulnerabilities)) {
    // String entries only say that a dependency is affected; it has its own record.
    for (const advisory of record.via.filter((via) => typeof via === 'object')) {
      const id = advisory.url.split('/').pop();
      const shippedNodes = record.nodes.filter((node) => isShipped(node, lockfile));
      const finding = {
        id,
        name: record.name,
        severity: advisory.severity,
        title: advisory.title,
        nodes: shippedNodes.length > 0 ? shippedNodes : record.nodes,
      };
      if (shippedNodes.length === 0) result.buildOnly.push(finding);
      else if (accepted[id]) result.accepted.push({ ...finding, reason: accepted[id] });
      else result.blocked.push(finding);
    }
  }
  return result;
}

function evaluateAuditResult(result, lockfile, accepted = ACCEPTED) {
  if (result.error || result.signal || ![0, 1].includes(result.status)) {
    throw new Error(`npm audit failed to run: ${result.error?.message || result.signal || `exit ${result.status}`}`);
  }
  if (!result.stdout) {
    throw new Error(`npm audit produced no JSON output${result.stderr ? `: ${result.stderr.trim()}` : ''}`);
  }

  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    throw new Error('npm audit returned invalid JSON');
  }

  const findings = classifyReport(report, lockfile, accepted);
  const reported = Object.keys(report.vulnerabilities).length;
  if (result.status === 0 && reported > 0) {
    throw new Error('npm audit reported vulnerabilities with a success exit code');
  }
  if (result.status === 1 && reported === 0) {
    throw new Error('npm audit failed without reporting vulnerabilities');
  }
  return findings;
}

function describe({ id, severity, title, nodes }) {
  return `${severity} ${id} in ${nodes.join(', ')}: ${title}`;
}

function main() {
  try {
    const lockfile = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package-lock.json'), 'utf8'));
    const findings = evaluateAuditResult(spawnSync('npm', ['audit', '--json'], {
      encoding: 'utf8',
      shell: process.platform === 'win32',
    }), lockfile);
    for (const [name, group] of Map.groupBy(findings.buildOnly, (finding) => finding.name)) {
      console.warn(`[audit] build tools only: ${name} has ${group.length} (${group.map(({ id }) => id).join(', ')})`);
    }
    for (const finding of findings.accepted) console.warn(`[audit] accepted: ${describe(finding)} (${finding.reason})`);
    for (const finding of findings.blocked) console.error(`[audit] shipped: ${describe(finding)}`);
    if (findings.blocked.length > 0) {
      throw new Error(`${findings.blocked.length} unaccepted advisories in packages whim ships`);
    }
    console.log('[audit] no unaccepted advisories in packages whim ships');
  } catch (error) {
    console.error(`[audit] ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = { evaluateAuditResult };
