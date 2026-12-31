import { describe, expect, it } from "vitest";
import { handleReleaseCompletion } from "../../../tools/release-retry.js";

const repo = { full_name: "Pomerado/pomerado" };
const run = {
  id: 123,
  path: ".github/workflows/release.yml",
  event: "push",
  repository: repo,
  head_repository: repo,
  head_branch: "main",
  head_sha: "a".repeat(40),
  run_attempt: 1,
  status: "completed",
  conclusion: "failure",
};
const browser = { name: "check / Browser tests (2/16)", runner_id: 987 };
const cancelled = { ...browser, conclusion: "cancelled" };
const skipped = { name: "canary", conclusion: "skipped", runner_id: null };

function simulate({
  completed = run,
  latest = completed,
  jobs = [cancelled, skipped],
  main = run.head_sha,
  rerunError,
}: {
  completed?: typeof run;
  latest?: typeof run;
  jobs?: Array<{ name: string; conclusion: string; runner_id: number | null }>;
  main?: string;
  rerunError?: Error;
} = {}) {
  const reruns: number[] = [];
  const result = () =>
    handleReleaseCompletion(completed, {
      getRun: () => latest,
      getFirstAttemptJobs: () => jobs,
      getMainSha: () => main,
      rerunFailedJobs: (id: number) => {
        if (rerunError) throw rerunError;
        reruns.push(id);
      },
    });
  return { result, reruns };
}

describe("release completion", () => {
  it.each(["cancelled", "timed_out"])("restarts failed jobs after a %s job", (conclusion) => {
    const { result, reruns } = simulate({ jobs: [{ ...browser, conclusion }, skipped] });
    expect(result()).toBe("retried");
    expect(reruns).toEqual([run.id]);
  });

  it("keeps the alert for a real test failure, even if a dependent job is cancelled without a runner", () => {
    const { result, reruns } = simulate({
      jobs: [
        { ...browser, conclusion: "failure" },
        { ...skipped, conclusion: "cancelled" },
      ],
    });
    expect(result()).toBe("alert");
    expect(reruns).toEqual([]);
  });

  it("retries a whole-run cancellation if a job was cut off before it got a runner", () => {
    const { result, reruns } = simulate({
      completed: { ...run, conclusion: "cancelled" },
      jobs: [{ ...cancelled, runner_id: null }, skipped],
    });
    expect(result()).toBe("retried");
    expect(reruns).toEqual([run.id]);
  });

  it("ignores a replaced run that did not start any jobs", () => {
    const { result, reruns } = simulate({
      completed: { ...run, conclusion: "cancelled" },
      jobs: [],
      main: "b".repeat(40),
    });
    expect(result()).toBe("ignored");
    expect(reruns).toEqual([]);
  });

  it("does not retry a superseded canary, even when a browser shard was cut off", () => {
    const { result, reruns } = simulate({ main: "b".repeat(40) });
    expect(result()).toBe("alert");
    expect(reruns).toEqual([]);
  });

  it("does not retry or alert if the publish job succeeded", () => {
    const { result, reruns } = simulate({
      jobs: [cancelled, { ...skipped, conclusion: "success" }],
    });
    expect(result()).toBe("ignored");
    expect(reruns).toEqual([]);
  });

  it.each([
    { run_attempt: 2 },
    { event: "workflow_dispatch" },
    { head_branch: "another-branch" },
    { head_repository: { full_name: "another/pomerado" } },
    { path: ".github/workflows/another-release.yml" },
    { conclusion: "success" },
  ])("ignores a run outside the retry workflow's scope (%j)", (overrides) => {
    const { result, reruns } = simulate({ completed: { ...run, ...overrides } });
    expect(result()).toBe("ignored");
    expect(reruns).toEqual([]);
  });

  it("ignores a stale completion when another attempt has already started", () => {
    const { result, reruns } = simulate({ latest: { ...run, run_attempt: 2, status: "queued" } });
    expect(result()).toBe("ignored");
    expect(reruns).toEqual([]);
  });

  it("does not report a retry when GitHub refuses to enqueue it", () => {
    const error = new Error("GitHub refused the retry");
    const { result, reruns } = simulate({ rerunError: error });
    expect(result).toThrow(error);
    expect(reruns).toEqual([]);
  });
});
