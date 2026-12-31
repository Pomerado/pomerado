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
const browser = { id: 10, name: "check / Browser tests (2/16)", runner_id: 987 };
const cancelled = { ...browser, conclusion: "cancelled" };
const skipped = { id: 11, name: "canary", conclusion: "skipped", runner_id: null };
const jobAnnotation = (message: string) => ({
  path: ".github",
  start_line: 1,
  annotation_level: "failure",
  message,
});
const timeLimit = jobAnnotation("The job has exceeded the maximum execution time of 15m0s");
const runnerLost = jobAnnotation(
  "The hosted runner: GitHub Actions 123 lost communication with the server. Anything in your workflow that terminates the runner process can cause this error.",
);
const cancelledByPerson = jobAnnotation("The run was canceled by @octocat.");

function simulate({
  completed = run,
  latest = completed,
  jobs = [cancelled, skipped],
  annotations = { [browser.id]: [timeLimit] },
  main = run.head_sha,
  rerunError,
  annotationsError,
}: {
  completed?: typeof run;
  latest?: typeof run;
  jobs?: Array<{ id: number; name: string; conclusion: string; runner_id: number | null }>;
  annotations?: Record<number, ReturnType<typeof jobAnnotation>[]>;
  main?: string;
  rerunError?: Error;
  annotationsError?: Error;
} = {}) {
  const reruns: number[] = [];
  const result = () =>
    handleReleaseCompletion(completed, {
      getRun: () => latest,
      getFirstAttemptJobs: () => jobs,
      getJobAnnotations: (id: number) => {
        if (annotationsError) throw annotationsError;
        return annotations[id] ?? [];
      },
      getMainSha: () => main,
      rerunFailedJobs: (id: number) => {
        if (rerunError) throw rerunError;
        reruns.push(id);
      },
    });
  return { result, reruns };
}

describe("release completion", () => {
  it.each([
    ["cancelled", [timeLimit]],
    ["timed_out", []],
    ["failure", [runnerLost]],
  ] as const)("restarts failed jobs after a %s job with a known cut-off reason", (conclusion, evidence) => {
    const { result, reruns } = simulate({
      jobs: [{ ...browser, conclusion }, skipped],
      annotations: { [browser.id]: [...evidence] },
    });
    expect(result()).toBe("retried");
    expect(reruns).toEqual([run.id]);
  });

  it("keeps the alert for a real test failure, even if a dependent job is cancelled without a runner", () => {
    const { result, reruns } = simulate({
      jobs: [
        { ...browser, conclusion: "failure" },
        { ...skipped, conclusion: "cancelled" },
      ],
      annotations: {},
    });
    expect(result()).toBe("alert");
    expect(reruns).toEqual([]);
  });

  it("does not retry a run that a person cancelled", () => {
    const { result, reruns } = simulate({
      completed: { ...run, conclusion: "cancelled" },
      annotations: { [browser.id]: [cancelledByPerson] },
    });
    expect(result()).toBe("alert");
    expect(reruns).toEqual([]);
  });

  it("does not send a second alert if the original Release already alerted", () => {
    const { result, reruns } = simulate({
      completed: { ...run, conclusion: "cancelled" },
      jobs: [cancelled, skipped, { ...browser, id: 12, name: "alert", conclusion: "success" }],
      annotations: { [browser.id]: [cancelledByPerson] },
    });
    expect(result()).toBe("ignored");
    expect(reruns).toEqual([]);
  });

  it("honors a person's cancellation even if another job timed out", () => {
    const other = { ...cancelled, id: 12 };
    const { result, reruns } = simulate({
      completed: { ...run, conclusion: "cancelled" },
      jobs: [cancelled, other, skipped],
      annotations: { [browser.id]: [timeLimit], [other.id]: [cancelledByPerson] },
    });
    expect(result()).toBe("alert");
    expect(reruns).toEqual([]);
  });

  it("does not retry a run with only a generic cancellation annotation", () => {
    const { result, reruns } = simulate({
      annotations: { [browser.id]: [jobAnnotation("The operation was canceled.")] },
    });
    expect(result()).toBe("alert");
    expect(reruns).toEqual([]);
  });

  it("does not treat a step's own diagnostic as a job time limit", () => {
    const { result, reruns } = simulate({
      annotations: { [browser.id]: [{ ...timeLimit, start_line: 25 }] },
    });
    expect(result()).toBe("alert");
    expect(reruns).toEqual([]);
  });

  it("leaves the retry unconfirmed when GitHub will not return the cancellation reason", () => {
    const error = new Error("GitHub refused the annotations request");
    const { result, reruns } = simulate({ annotationsError: error });
    expect(result).toThrow(error);
    expect(reruns).toEqual([]);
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
