# Pi Workflow: Phase 7

This package implements Precap, Plan, Implementation, deterministic Quality gates, independent read-only Verification, and GitHub publication. It snapshots Jira through `acli`, runs fresh Pi sessions in owned detached worktrees, and captures an immutable candidate bundle. Quality and Verification each use a separate worktree pinned to that exact candidate SHA.

Quality uses baseline npm scripts; candidate changes to those scripts or package-manager policy block the run. Plan-proposed commands are never executed directly; if one is not covered by a recognized baseline npm gate, the run blocks rather than silently skipping it. When dependencies are declared, it requires a baseline lockfile and installs with lifecycle scripts disabled. It runs the baseline test script and any baseline lint, typecheck, or build scripts. A passing test command must report a nonzero test count and a recognizable JavaScript/TypeScript test registration.

The independent verifier gets the Jira snapshot, frozen requirements and Plan, candidate diff/source, and actual Quality evidence. It does not get the implementation agent's report or reasoning and has read-only tools. It must account for every acceptance criterion, cite trusted evidence, and match the candidate SHA. The verifier cannot run temporary tests in this phase; insufficient evidence blocks readiness.

Publication re-fetches Jira and the target branch, verifies all prior evidence hashes, pushes a unique run-owned branch using a create-only lease, and opens a draft PR. It waits up to 30 minutes for at least one discoverable required check and requires every required check to pass on the exact candidate head. Only then does it mark the PR ready; GitHub must report at least one review request, normally through repository Code Owners. Existing open PRs for the Jira key, moved Jira/base inputs, missing required CI, changed PR heads, or absent review routing block readiness. Failed runs preserve the branch/PR and a private side-effect record; no remote work is deleted and no merge is attempted. PR text contains a sanitized summary, check results, and residual-risk count; full risk descriptions and local logs remain private in the run artifacts.

The zero-config Quality adapter supports npm projects only; other stacks, missing tests, unverifiable test counts, changed gate scripts, or unavailable reproducible dependencies fail closed. Pi and quality processes run as the current OS user; tool allowlists and environment scrubbing are not an OS sandbox. Quality logs and run artifacts are stored privately. On terminal failure, a fresh read-only Pi session receives bounded, allowlisted, redacted evidence and emits a structured `diagnosis.json`; it cannot change the original result or retry. If analysis fails, a uniform fallback preserves the original failure. Diagnosis and proposed changes are advisory only. Publication requires authenticated `gh` access to a GitHub origin and repository-required CI/review routing.

The outcome collector polls successful published runs, records GitHub review/merge observations in append-only `lifecycle.jsonl`, and refreshes a private `recap.json`. It correlates by the recorded PR number and validates the PR URL. It records the observed PR head and, after merge, the final PR head separately from the merge commit. A changed head is flagged as authorship-unknown; Git author metadata is never used to claim human intervention. Human-adjudicated defects and lessons can be appended separately. The collector records baseline, candidate, and final pre-merge SHAs and uses GitHub commit comparisons for net line churn and rework ratio where the candidate and final head are directly comparable. It records files without patches separately and does not infer authorship or archive a local copy of the final source tree. `collect-outcomes` is available as a one-shot CLI command; continuous collection requires an external scheduler or webhook runner.

`pi-workflow report` writes a private local evaluation snapshot and append-only history under `~/.pi-workflow/runs/<repo-id>/metrics/`. It reports per-stage pass rates and observed durations, mandatory acceptance-check coverage, publication outcomes, comparable net code churn, failure-analysis coverage, and adjudicated first-pass autonomy, defect escape, false-blocking, and human intervention. Unknown and unadjudicated values remain null rather than zero. Golden-task evaluation is not configured.

After reviewing an outcome, an authorized human can append a versioned adjudication using `pi-workflow adjudicate-outcome <JIRA-KEY> <RUN-ID> <JSON-FILE>`. Adjudications require evidence references, are stored append-only in the run lifecycle log, and later revisions supersede earlier revisions for reporting. The input object contains `schemaVersion`, `adjudicator`, `accepted`, `postVerificationDefects` (`id`, `shouldHaveBeenCaught`, `evidence`), `blockingFindings` (`id`, `falsePositive`, `evidence`), `humanIntervention` (`correctiveCodeChanges`, `activeMinutes`, `evidence`), and `lessons`.

## Requirements

Node.js 22.6 or newer, Git, Pi, authenticated `acli` and `gh` access, and a configured Pi model. No external workflow configuration is required. The repo must have a GitHub `origin` remote and an advertised default branch discoverable from `origin`; its GitHub settings must expose required CI and route at least one review request.

## Run and test

```sh
cd /path/to/pi-workflow
npm test
cd /path/to/target-repository
node --experimental-strip-types /path/to/pi-workflow/src/cli.ts https://company.atlassian.net/browse/PROJ-123
node --experimental-strip-types /path/to/pi-workflow/src/cli.ts collect-outcomes
node --experimental-strip-types /path/to/pi-workflow/src/cli.ts report
node --experimental-strip-types /path/to/pi-workflow/src/cli.ts adjudicate-outcome PROJ-123 PROJ-123-20250101-abc12345 /path/to/adjudication.json
```

Run records are written under `~/.pi-workflow/runs` with restrictive directory and file permissions. A per-ticket lock prevents concurrent local runs; stale locks require manual inspection and removal. Cleanup attempts each owned worktree independently; failures are recorded in `cleanup-failure.json`, failed worktrees still present are identified for preservation, and the outcome is marked STOPPED rather than ready for review. Tests use fixture Jira/GitHub adapters and do not contact Jira, GitHub, or invoke an LLM. Live `acli`/`gh` behavior, required-check discovery, Code Owners routing, and real model behavior still need validation in an authenticated repository.
