import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

const repository = "Pomerado/pomerado";

interface Run {
  id: number;
  path: string;
  event: string;
  repository: { full_name: string };
  head_repository: { full_name: string } | null;
  head_branch: string;
  head_sha: string;
  run_attempt: number;
  status: string;
  conclusion: string | null;
}

interface Job {
  id: number;
  name: string;
  conclusion: string | null;
}

interface Annotation {
  path: string;
  start_line: number;
  annotation_level: string;
  message: string;
}

interface GitHub {
  getRun(id: number): Run;
  getFirstAttemptJobs(id: number): Job[];
  getJobAnnotations(id: number): Annotation[];
  getMainSha(): string;
  rerunFailedJobs(id: number): void;
}

function isFirstCanary(run: Run): boolean {
  return (
    run.path === ".github/workflows/release.yml" &&
    run.repository.full_name === repository &&
    run.head_repository?.full_name === repository &&
    run.event === "push" &&
    run.head_branch === "main" &&
    run.run_attempt === 1 &&
    run.status === "completed" &&
    ["failure", "cancelled", "timed_out"].includes(run.conclusion ?? "")
  );
}

export function handleReleaseCompletion(run: Run, github: GitHub): "ignored" | "alert" | "retried" {
  if (!isFirstCanary(run)) return "ignored";

  const jobs = github.getFirstAttemptJobs(run.id);
  if (jobs.some((job) => ["canary", "alert"].includes(job.name) && job.conclusion === "success"))
    return "ignored";
  if (run.conclusion === "cancelled" && jobs.length === 0) return "ignored";
  const failed = jobs.filter((job) =>
    ["failure", "cancelled", "timed_out"].includes(job.conclusion ?? ""),
  );
  const reasons = failed.flatMap((job) =>
    github
      .getJobAnnotations(job.id)
      .filter(
        (note) =>
          note.path === ".github" && note.start_line === 1 && note.annotation_level === "failure",
      )
      .map((note) => note.message),
  );
  if (reasons.some((reason) => /^The (?:run|job) was cancell?ed by\b/.test(reason))) return "alert";
  const cutOff =
    failed.some((job) => job.conclusion === "timed_out") ||
    reasons.some(
      (reason) =>
        /^The job has exceeded the maximum execution time of \d/.test(reason) ||
        /^The (?:self-hosted|hosted) runner(?:[: ].*?)? lost communication with the server\b/.test(
          reason,
        ),
    );
  if (!cutOff) return "alert";
  if (!isFirstCanary(github.getRun(run.id))) return "ignored";
  if (github.getMainSha() !== run.head_sha) return "alert";

  github.rerunFailedJobs(run.id);
  return "retried";
}

function main(): void {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!eventPath || !outputPath) throw new Error("Missing GitHub Actions event or outputs file.");
  const { workflow_run: run } = JSON.parse(readFileSync(eventPath, "utf8")) as { workflow_run: Run };
  const api = (path: string, ...args: string[]) =>
    execFileSync("gh", ["api", `repos/${repository}/${path}`, ...args], { encoding: "utf8" });
  const pages = <T>(path: string) =>
    JSON.parse(api(`${path}?per_page=100`, "--paginate", "--slurp")) as T[];
  const outcome = handleReleaseCompletion(run, {
    getRun: (id) => JSON.parse(api(`actions/runs/${id}`)) as Run,
    getFirstAttemptJobs: (id) =>
      pages<{ jobs: Job[] }>(`actions/runs/${id}/attempts/1/jobs`).flatMap((page) => page.jobs),
    getJobAnnotations: (id) => pages<Annotation[]>(`check-runs/${id}/annotations`).flat(),
    getMainSha: () => api("git/ref/heads/main", "--jq", ".object.sha").trim(),
    rerunFailedJobs: (id) => {
      api(`actions/runs/${id}/rerun-failed-jobs`, "--method", "POST");
    },
  });
  process.stdout.write(`Release retry: ${outcome}\n`);
  appendFileSync(outputPath, `outcome=${outcome}\n`);
}

if (import.meta.main) main();
