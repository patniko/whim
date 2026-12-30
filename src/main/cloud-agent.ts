import { execFile } from 'child_process';
import { promisify } from 'util';
import { detectSSOError, fetchRepoMetadata, prepareForkedWriteContext } from './github-public';

const run = promisify(execFile);

export interface CloudJobResult {
  jobId: string;
  sessionId: string;
  actor: { id: string; login: string };
  createdAt: string;
  updatedAt: string;
}

export interface CloudJobFallbackInfo {
  /** Owner/repo the job was actually launched against (= fork). */
  effectiveOwner: string;
  effectiveRepo: string;
  /** Upstream the user originally pointed at. */
  upstream: { owner: string; repo: string };
  /** Fork's HTML URL — useful for surfacing in the UI. */
  forkUrl: string;
  /** True when this run created the fork; false when it already existed. */
  forkCreated: boolean;
  reason: 'sso_blocked';
}

export interface CloudJobStatus {
  jobId: string;
  sessionId: string;
  problemStatement: string;
  status: string;
  result?: string;
  actor: { id: string; login: string };
  createdAt: string;
  updatedAt: string;
  pullRequest?: { id: string; number: number; url?: string };
  workflowRun?: { id: string };
  error?: { message: string };
}

/**
 * Parse git remote origin URL to extract owner/repo.
 * Supports HTTPS and SSH formats:
 *   https://github.com/owner/repo.git
 *   git@github.com:owner/repo.git
 */
export function parseGitRemote(remoteUrl: string): { owner: string; repo: string } | null {
  const match = remoteUrl.trim().match(/github\.com(?::\d+)?[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  return match ? { owner: match[1], repo: match[2] } : null;
}

/**
 * Get the owner/repo for the workspace by reading git remote origin.
 */
export async function getWorkspaceRepo(workspacePath: string): Promise<{ owner: string; repo: string } | null> {
  try {
    const { stdout } = await run('git', ['remote', 'get-url', 'origin'], { cwd: workspacePath });
    return parseGitRemote(stdout);
  } catch {
    return null;
  }
}

/** The token behind whim's own GitHub sign-in. */
async function getSignedInToken(): Promise<string | undefined> {
  const { getCopilotClient } = await import('./ai');
  const account = getCopilotClient()?.rpc.account;
  const { authInfo } = await account?.getCurrentAuth() ?? {};
  // The job API lives on github.com: a token for another host is no use there, and not ours to send.
  if (!authInfo || !/^(https:\/\/)?github\.com\/?$/.test(authInfo.host)) return undefined;
  if ('token' in authInfo) return authInfo.token;
  if (authInfo.type !== 'user') return undefined;
  const users = await account!.getAllUsers();
  return users.find(user => user.authInfo.type === 'user'
    && user.authInfo.login === authInfo.login && user.authInfo.host === authInfo.host)?.token;
}

/**
 * A GitHub token: from whim's own sign-in, then the environment, then the
 * GitHub CLI. An app opened from Finder does not get the shell's PATH, so the
 * places Homebrew installs `gh` are tried by name.
 */
export async function getGitHubToken(): Promise<string | null> {
  try {
    const token = await getSignedInToken();
    if (token) return token;
  } catch (error) {
    console.warn('[cloud-agent] Could not read the GitHub sign-in:', error);
  }

  for (const variable of ['GITHUB_TOKEN', 'GH_TOKEN', 'COPILOT_GITHUB_TOKEN']) {
    if (process.env[variable]) return process.env[variable]!;
  }

  for (const gh of ['gh', ...(process.platform === 'darwin' ? ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'] : [])]) {
    try {
      const token = (await run(gh, ['auth', 'token'])).stdout.trim();
      if (token) return token;
    } catch { /* not installed there, or not signed in */ }
  }
  return null;
}

/**
 * Get the Copilot API base URL. Uses environment variable or fetches from
 * the GitHub Copilot API endpoint.
 */
async function getCopilotApiBaseUrl(token: string): Promise<string> {
  if (process.env.COPILOT_API_URL) return process.env.COPILOT_API_URL;

  // Fetch the Copilot user endpoint to discover the API URL
  try {
    const resp = await fetch('https://api.github.com/copilot_internal/v2/token', {
      headers: {
        'Authorization': `token ${token}`,
        'Accept': 'application/json',
      },
    });
    if (resp.ok) {
      const data = await resp.json() as { endpoints?: { api?: string } };
      if (data.endpoints?.api) return data.endpoints.api;
    }
  } catch { /* fallback below */ }

  // Fallback: standard Copilot API URL
  return 'https://api.githubcopilot.com';
}

/** Start a job, returning the raw response on failure so the caller can decide whether to fall back. */
async function launchCloudAgentRaw(
  owner: string,
  repo: string,
  prompt: string,
  token: string,
): Promise<{ ok: true; result: CloudJobResult } | { ok: false; response: Response; bodyText: string }> {
  const baseUrl = await getCopilotApiBaseUrl(token);
  const url = `${baseUrl}/agents/swe/v1/jobs/${owner}/${repo}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `token ${token}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    },
    body: JSON.stringify({
      problem_statement: prompt,
      pull_request: { body_suffix: 'Created from whim app.' },
      event_type: 'intent_app',
    }),
  });
  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    return { ok: false, response, bodyText };
  }
  const data = (await response.json()) as {
    job_id: string;
    session_id: string;
    actor: { id: string; login: string };
    created_at: string;
    updated_at: string;
  };
  return {
    ok: true,
    result: {
      jobId: data.job_id,
      sessionId: data.session_id,
      actor: data.actor,
      createdAt: data.created_at,
      updatedAt: data.updated_at,
    },
  };
}

export interface LaunchCloudAgentWithFallbackResult {
  result: CloudJobResult;
  fallback?: CloudJobFallbackInfo;
}

function refusedMessage(owner: string, repo: string): string {
  return `GitHub did not start the Copilot cloud agent for ${owner}/${repo}. Check that it is turned on for that repository and that your account can use it there.`;
}

/**
 * Launch a cloud agent against `owner/repo`, falling back to a fork in the
 * user's namespace when the upstream is SSO-gated and public. This makes
 * "review and modify public repos" work without forcing the user through
 * an org SSO authorization prompt for a token they never needed in the
 * first place.
 *
 * Returns the underlying CloudJobResult plus an optional `fallback` block
 * the UI can use to explain "we launched on your fork at <forkUrl>".
 */
export async function launchCloudAgentWithFallback(
  owner: string,
  repo: string,
  prompt: string,
  token: string,
): Promise<LaunchCloudAgentWithFallbackResult | { error: string }> {
  let attempt: Awaited<ReturnType<typeof launchCloudAgentRaw>>;
  try {
    attempt = await launchCloudAgentRaw(owner, repo, prompt, token);
  } catch (err: any) {
    console.error('[cloud-agent] Launch error:', err);
    return { error: 'Could not reach GitHub to start the Copilot cloud agent. Check your connection and try again.' };
  }

  if (attempt.ok) {
    return { result: attempt.result };
  }

  // Non-OK upstream response. Decide whether to fall back.
  const sso = detectSSOError(attempt.response);
  if (!sso) {
    console.error(`[cloud-agent] Job creation failed (${attempt.response.status}): ${attempt.bodyText}`);
    return { error: refusedMessage(owner, repo) };
  }

  // SSO-gated. Check if the upstream is public — if so we can fork.
  const authorize = sso.authorizeUrl
    ? `Authorize your GitHub sign-in for that organization at ${sso.authorizeUrl}, then try again.`
    : 'Authorize your GitHub sign-in for that organization on GitHub, then try again.';
  const meta = await fetchRepoMetadata(owner, repo, null);
  if ('error' in meta) {
    console.error(`[cloud-agent] Could not check the visibility of ${owner}/${repo}: ${meta.error}`);
    return { error: `The organization that owns ${owner}/${repo} requires single sign-on. ${authorize}` };
  }
  if (meta.isPrivate) {
    return { error: `${owner}/${repo} is private and its organization requires single sign-on. ${authorize}` };
  }

  // Public + SSO-gated → fork and retry.
  console.warn(`[cloud-agent] Upstream ${owner}/${repo} returned SSO ${attempt.response.status}; falling back to a fork.`);
  const fork = await prepareForkedWriteContext(owner, repo, token);
  if ('error' in fork) {
    console.error(`[cloud-agent] Could not fork ${owner}/${repo}: ${fork.error}`);
    return { error: `The organization that owns ${owner}/${repo} requires single sign-on, and whim could not fork it to your account. ${authorize}` };
  }

  let forkAttempt: Awaited<ReturnType<typeof launchCloudAgentRaw>>;
  try {
    forkAttempt = await launchCloudAgentRaw(fork.owner, fork.repo, prompt, token);
  } catch (err: any) {
    console.error('[cloud-agent] Launch error on the fork:', err);
    return { error: 'Could not reach GitHub to start the Copilot cloud agent. Check your connection and try again.' };
  }
  if (!forkAttempt.ok) {
    console.error(`[cloud-agent] Fork-fallback job creation failed (${forkAttempt.response.status}): ${forkAttempt.bodyText}`);
    return { error: refusedMessage(fork.owner, fork.repo) };
  }

  const fallback: CloudJobFallbackInfo = {
    effectiveOwner: fork.owner,
    effectiveRepo: fork.repo,
    upstream: fork.upstream,
    forkUrl: fork.htmlUrl,
    forkCreated: fork.created,
    reason: 'sso_blocked',
  };
  return { result: forkAttempt.result, fallback };
}

/**
 * Poll cloud agent job status.
 */
export async function getCloudJobStatus(
  owner: string,
  repo: string,
  jobId: string,
  token: string,
): Promise<CloudJobStatus | { error: string; missing?: boolean }> {
  try {
    const baseUrl = await getCopilotApiBaseUrl(token);
    const url = `${baseUrl}/agents/swe/v1/jobs/${owner}/${repo}/${jobId}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `token ${token}`,
        'Accept': 'application/json',
      },
    });

    if (!response.ok) {
      return { error: `Status check failed: ${response.status}`, missing: response.status === 404 || response.status === 410 };
    }

    const data = await response.json() as {
      job_id: string;
      session_id: string;
      problem_statement: string;
      status: string;
      result?: string;
      actor: { id: string; login: string };
      created_at: string;
      updated_at: string;
      pull_request?: { id: string; number: number };
      workflow_run?: { id: string };
      error?: { message: string };
    };

    let prUrl: string | undefined;
    if (data.pull_request?.number) {
      prUrl = `https://github.com/${owner}/${repo}/pull/${data.pull_request.number}`;
    }

    return {
      jobId: data.job_id,
      sessionId: data.session_id,
      problemStatement: data.problem_statement,
      status: data.status,
      result: data.result,
      actor: data.actor,
      createdAt: data.created_at,
      updatedAt: data.updated_at,
      pullRequest: data.pull_request ? { ...data.pull_request, url: prUrl } : undefined,
      workflowRun: data.workflow_run,
      ...(data.error ? { error: data.error } : {}),
    };
  } catch (err: any) {
    return { error: err.message || 'Failed to check cloud job status' };
  }
}
