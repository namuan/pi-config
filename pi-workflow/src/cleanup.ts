export interface CleanupFailureDetail {
  resource: string;
  message: string;
  path?: string;
  preservedPath?: string;
}

export class CleanupFailure extends Error {
  readonly failures: CleanupFailureDetail[];

  constructor(failures: CleanupFailureDetail[]) {
    super(`Cleanup failed for ${failures.length} owned resource${failures.length === 1 ? "" : "s"}`);
    this.name = "CleanupFailure";
    this.failures = failures;
  }
}
