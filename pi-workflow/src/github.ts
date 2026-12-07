import { captureCommand } from "./process.ts";

export interface GitHubRepository {
  host: string;
  owner: string;
  name: string;
}

export interface PullRequestRecord {
  number: number;
  url: string;
  title: string;
  state: string;
  isDraft: boolean;
  headSha: string;
  baseBranch: string;
  baseSha: string;
  reviewRequests: unknown[];
}

export interface PullRequestOutcome {
  number: number;
  url: string;
  state: string;
  isDraft: boolean;
  headSha: string;
  baseBranch: string;
  baseSha: string;
  mergedAt: string | null;
  closedAt: string | null;
  mergeCommitSha: string | null;
  reviews: Array<{ author: string | null; state: string; submittedAt: string | null }>;
  commits: string[];
}

export interface CommitComparison {
  status: string;
  aheadBy: number;
  behindBy: number;
  totalFiles: number;
  additions: number;
  deletions: number;
  filesWithoutPatch: number;
  complete: boolean;
}

export interface RequiredCheck {
  name: string;
  workflow: string;
  bucket: string;
  state: string;
  link?: string;
}

export interface GitHubPublisher {
  validateAccess(repository: GitHubRepository): Promise<void>;
  listOpenPullRequests(repository: GitHubRepository, jiraKey: string): Promise<Array<{ number: number; title: string; url: string; headSha: string; isDraft: boolean }>>;
  createDraftPullRequest(repository: GitHubRepository, baseBranch: string, headBranch: string, title: string, bodyPath: string): Promise<{ number: number; url: string }>;
  getPullRequest(repository: GitHubRepository, number: number): Promise<PullRequestRecord>;
  requiredChecks(repository: GitHubRepository, number: number): Promise<RequiredCheck[]>;
  getPullRequestOutcome(repository: GitHubRepository, number: number): Promise<PullRequestOutcome>;
  compareCommits(repository: GitHubRepository, baseSha: string, headSha: string): Promise<CommitComparison>;
  markReady(repository: GitHubRepository, number: number): Promise<void>;
  markDraft(repository: GitHubRepository, number: number): Promise<void>;
}

function redact(value: string): string {
  return value
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/(https?:\/\/)[^/\s:@]+:[^@\s/]+@/gi, "$1[REDACTED]@");
}

function parseObject(text: string, description: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`GitHub CLI returned malformed JSON for ${description}`);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`GitHub CLI returned an invalid ${description}`);
  return value as Record<string, unknown>;
}

function parseArray(text: string, description: string): unknown[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`GitHub CLI returned malformed JSON for ${description}`);
  }
  if (!Array.isArray(value)) throw new Error(`GitHub CLI returned an invalid ${description}`);
  return value;
}

function repositoryArgument(repository: GitHubRepository): string {
  return `${repository.host}/${repository.owner}/${repository.name}`;
}

function pullRequest(value: Record<string, unknown>): PullRequestRecord {
  const number = value.number;
  const url = value.url;
  const title = value.title;
  const state = value.state;
  const isDraft = value.isDraft;
  const headSha = value.headRefOid;
  const baseBranch = value.baseRefName;
  const baseSha = value.baseRefOid;
  const reviewRequests = value.reviewRequests;
  if (!Number.isSafeInteger(number) || typeof url !== "string" || typeof title !== "string" || typeof state !== "string" || typeof isDraft !== "boolean" || typeof headSha !== "string" || !/^[a-f0-9]{40,64}$/i.test(headSha) || typeof baseBranch !== "string" || typeof baseSha !== "string" || !/^[a-f0-9]{40,64}$/i.test(baseSha) || !Array.isArray(reviewRequests)) throw new Error("GitHub pull request metadata is incomplete or malformed");
  return { number: number as number, url, title, state, isDraft, headSha, baseBranch, baseSha, reviewRequests };
}

export function parseGitHubRemote(remote: string): GitHubRepository {
  let host: string;
  let pathname: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) {
    let url: URL;
    try {
      url = new URL(remote);
    } catch {
      throw new Error("GitHub publication requires a valid HTTPS or SSH origin remote");
    }
    if (!["https:", "ssh:"].includes(url.protocol) || url.username && !/^git$/i.test(url.username) || url.password || url.port || url.search || url.hash) throw new Error("GitHub publication requires an HTTPS or SSH origin remote without credentials, port, query, or fragment");
    host = url.hostname.toLowerCase();
    pathname = url.pathname;
  } else {
    const match = remote.match(/^(?:[^@/]+@)?([^:/]+):([^?#]+)$/);
    if (!match) throw new Error("GitHub publication requires an HTTPS or SSH origin remote");
    host = match[1].toLowerCase();
    pathname = `/${match[2]}`;
  }
  const segments = pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").split("/");
  if (!/^[a-z0-9.-]+$/i.test(host) || segments.length !== 2 || segments.some((segment) => !/^[a-z0-9_.-]+$/i.test(segment))) throw new Error("GitHub origin remote must identify exactly one host, owner, and repository");
  return { host, owner: segments[0], name: segments[1] };
}

export class GhCliPublisher implements GitHubPublisher {
  private readonly executable: string;
  private readonly cwd: string;

  constructor(cwd = process.cwd(), executable = "gh") {
    this.cwd = cwd;
    this.executable = executable;
  }

  private async run(args: string[], cwd: string, allowedExitCodes: number[] = [0]): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    const command = await captureCommand(this.executable, args, { cwd, timeoutMs: 60_000, maxBuffer: 1024 * 1024 });
    if (command.timedOut || command.outputExceeded || command.error || command.exitCode === null || !allowedExitCodes.includes(command.exitCode)) {
      const detail = redact(command.stderr.trim());
      throw new Error(`GitHub CLI ${args[0]} operation failed${command.exitCode === null ? "" : ` (exit ${command.exitCode})`}${detail ? `: ${detail}` : ""}`);
    }
    return command;
  }

  async validateAccess(repository: GitHubRepository): Promise<void> {
    await this.run(["auth", "status", "--hostname", repository.host], this.cwd);
    const { stdout } = await this.run(["repo", "view", repositoryArgument(repository), "--json", "nameWithOwner,url"], this.cwd);
    const value = parseObject(stdout, "repository identity");
    const expected = `${repository.owner}/${repository.name}`.toLowerCase();
    if (typeof value.nameWithOwner !== "string" || value.nameWithOwner.toLowerCase() !== expected || typeof value.url !== "string" || new URL(value.url).hostname.toLowerCase() !== repository.host) throw new Error("Authenticated GitHub repository does not match the origin remote");
  }

  async listOpenPullRequests(repository: GitHubRepository, jiraKey: string): Promise<Array<{ number: number; title: string; url: string; headSha: string; isDraft: boolean }>> {
    const { stdout } = await this.run(["pr", "list", "--repo", repositoryArgument(repository), "--state", "open", "--search", `${jiraKey} in:title`, "--limit", "1000", "--json", "number,title,url,headRefOid,isDraft"], this.cwd);
    const pullRequests = parseArray(stdout, "open pull request list").map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("GitHub pull request list contains a malformed entry");
      const pr = item as Record<string, unknown>;
      if (!Number.isSafeInteger(pr.number) || typeof pr.title !== "string" || typeof pr.url !== "string" || typeof pr.headRefOid !== "string" || !/^[a-f0-9]{40,64}$/i.test(pr.headRefOid) || typeof pr.isDraft !== "boolean") throw new Error("GitHub pull request list contains incomplete metadata");
      return { number: pr.number as number, title: pr.title, url: pr.url, headSha: pr.headRefOid, isDraft: pr.isDraft };
    });
    if (pullRequests.length >= 1000) throw new Error(`Open PR search for ${jiraKey} reached its safety limit`);
    return pullRequests;
  }

  async createDraftPullRequest(repository: GitHubRepository, baseBranch: string, headBranch: string, title: string, bodyPath: string): Promise<{ number: number; url: string }> {
    const { stdout } = await this.run(["pr", "create", "--repo", repositoryArgument(repository), "--base", baseBranch, "--head", headBranch, "--draft", "--no-maintainer-edit", "--title", title, "--body-file", bodyPath], this.cwd);
    const url = stdout.trim().split(/\s+/).find((item) => /^https:\/\//i.test(item));
    const match = url?.match(/\/pull\/(\d+)(?:\D|$)/);
    if (!url || !match) throw new Error("GitHub created or attempted a draft pull request but returned no verifiable pull request URL");
    return { number: Number(match[1]), url };
  }

  async getPullRequest(repository: GitHubRepository, number: number): Promise<PullRequestRecord> {
    const { stdout } = await this.run(["pr", "view", String(number), "--repo", repositoryArgument(repository), "--json", "number,url,title,state,isDraft,headRefOid,baseRefName,baseRefOid,reviewRequests"], this.cwd);
    return pullRequest(parseObject(stdout, "pull request metadata"));
  }

  async getPullRequestOutcome(repository: GitHubRepository, number: number): Promise<PullRequestOutcome> {
    const { stdout } = await this.run(["pr", "view", String(number), "--repo", repositoryArgument(repository), "--json", "number,url,state,isDraft,headRefOid,baseRefName,baseRefOid,mergedAt,closedAt,mergeCommit,reviews,commits"], this.cwd);
    const value = parseObject(stdout, "pull request outcome");
    const pr = pullRequest({ ...value, title: typeof value.title === "string" ? value.title : "", reviewRequests: Array.isArray(value.reviewRequests) ? value.reviewRequests : [] });
    const nullableString = (item: unknown): string | null => item === null || item === undefined ? null : typeof item === "string" ? item : (() => { throw new Error("GitHub pull request outcome contains malformed timestamps"); })();
    const mergeCommit = value.mergeCommit;
    const mergeCommitSha = mergeCommit && typeof mergeCommit === "object" && "oid" in mergeCommit && typeof mergeCommit.oid === "string" ? mergeCommit.oid : null;
    if (value.mergedAt !== null && value.mergedAt !== undefined && typeof value.mergedAt !== "string" || value.closedAt !== null && value.closedAt !== undefined && typeof value.closedAt !== "string") throw new Error("GitHub pull request outcome contains malformed timestamps");
    if (mergeCommit !== null && mergeCommit !== undefined && !mergeCommitSha) throw new Error("GitHub pull request outcome contains malformed merge commit");
    if (!Array.isArray(value.reviews) || !Array.isArray(value.commits)) throw new Error("GitHub pull request outcome is missing reviews or commits");
    const reviews = value.reviews.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("GitHub pull request outcome contains a malformed review");
      const review = item as Record<string, unknown>;
      const author = review.author && typeof review.author === "object" && "login" in review.author && typeof review.author.login === "string" ? review.author.login : null;
      if (review.state !== null && typeof review.state !== "string" || review.submittedAt !== null && review.submittedAt !== undefined && typeof review.submittedAt !== "string") throw new Error("GitHub pull request outcome contains malformed review metadata");
      return { author, state: typeof review.state === "string" ? review.state : "UNKNOWN", submittedAt: nullableString(review.submittedAt) };
    });
    const commits = value.commits.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item) || !("oid" in item) || typeof item.oid !== "string" || !/^[a-f0-9]{40,64}$/i.test(item.oid)) throw new Error("GitHub pull request outcome contains malformed commit metadata");
      return item.oid;
    });
    return { number: pr.number, url: pr.url, state: pr.state, isDraft: pr.isDraft, headSha: pr.headSha, baseBranch: pr.baseBranch, baseSha: pr.baseSha, mergedAt: nullableString(value.mergedAt), closedAt: nullableString(value.closedAt), mergeCommitSha, reviews, commits };
  }

  async compareCommits(repository: GitHubRepository, baseSha: string, headSha: string): Promise<CommitComparison> {
    if (![baseSha, headSha].every((sha) => /^[a-f0-9]{40,64}$/i.test(sha))) throw new Error("Commit comparison requires valid Git SHAs");
    const endpoint = `repos/${repository.owner}/${repository.name}/compare/${baseSha}...${headSha}`;
    const { stdout } = await this.run(["api", "--hostname", repository.host, endpoint], this.cwd);
    const value = parseObject(stdout, "commit comparison");
    if (typeof value.status !== "string" || !Number.isSafeInteger(value.ahead_by) || !Number.isSafeInteger(value.behind_by) || !Array.isArray(value.files)) throw new Error("GitHub commit comparison is incomplete or malformed");
    let additions = 0;
    let deletions = 0;
    let filesWithoutPatch = 0;
    for (const entry of value.files) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("GitHub commit comparison contains a malformed file");
      const file = entry as Record<string, unknown>;
      if (!Number.isSafeInteger(file.additions) || !Number.isSafeInteger(file.deletions)) throw new Error("GitHub commit comparison contains invalid line counts");
      additions += file.additions as number;
      deletions += file.deletions as number;
      if (typeof file.patch !== "string") filesWithoutPatch++;
    }
    const totalFiles = value.files.length;
    return { status: value.status, aheadBy: value.ahead_by as number, behindBy: value.behind_by as number, totalFiles, additions, deletions, filesWithoutPatch, complete: (value.status === "ahead" || value.status === "identical") && totalFiles < 300 };
  }

  async requiredChecks(repository: GitHubRepository, number: number): Promise<RequiredCheck[]> {
    const { stdout, stderr, exitCode } = await this.run(["pr", "checks", String(number), "--repo", repositoryArgument(repository), "--required", "--json", "name,workflow,bucket,state,link"], this.cwd, [0, 1, 8]);
    // gh reports an empty rollup on stderr before its JSON formatter runs.
    if (exitCode === 1 && !stdout.trim() && /^no (?:required )?checks reported on the '[^\r\n]+' branch$/.test(stderr.trim())) return [];
    return parseArray(stdout, "required CI checks").map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("GitHub required-check list contains a malformed entry");
      const check = item as Record<string, unknown>;
      if (typeof check.name !== "string" || typeof check.workflow !== "string" || typeof check.bucket !== "string" || typeof check.state !== "string") throw new Error("GitHub required-check list contains incomplete metadata");
      return { name: check.name, workflow: check.workflow, bucket: check.bucket, state: check.state, ...(typeof check.link === "string" ? { link: check.link } : {}) };
    });
  }

  async markReady(repository: GitHubRepository, number: number): Promise<void> {
    await this.run(["pr", "ready", String(number), "--repo", repositoryArgument(repository)], this.cwd);
  }

  async markDraft(repository: GitHubRepository, number: number): Promise<void> {
    await this.run(["pr", "ready", "--undo", String(number), "--repo", repositoryArgument(repository)], this.cwd);
  }
}
