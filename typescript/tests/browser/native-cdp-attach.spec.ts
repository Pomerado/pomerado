import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Worker } from "node:worker_threads";
import { test, expect } from "@playwright/test";
import { chromium, type BrowserContext, type Page } from "playwright";
import { Effect, Fiber } from "effect";
import {
  makePlaywrightExecutor,
  prewarmPlaywrightSpare,
} from "../../src/execution/playwright-execute.js";
import type {
  NativeCallPhase,
  PlaywrightExecutor,
  PlaywrightLibrary,
  PlaywrightOptions,
} from "../../src/execution/playwright-execute.js";
import { makeKernelCompatibility } from "../../src/runtime/kernel-compatibility.js";
import invoiceHeading from "../../authoring/examples/native-page.js";
import { ExecutionContext, makeEffectJournal } from "../../src/runtime/context.js";
import { Deadline } from "../../src/runtime/deadline.js";
import { executeKernelOperation } from "../../src/runtime/kernel-operation-run.js";
import { makeRunFiles, type FileHostHook } from "../../src/runtime/file-transfer.js";
import { startFileSite } from "./file-fixture.js";

const native = <A>(
  run: (executor: PlaywrightExecutor) => Promise<A>,
  options: PlaywrightOptions,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const executor = yield* makePlaywrightExecutor(options);
        return yield* Effect.tryPromise({
          try: () => run(executor),
          catch: (error) =>
            error instanceof Error ? error : new Error("Native fixture failed", { cause: error }),
        });
      }),
    ),
  );

/** Chromium writes its DevTools port file just after launch, so a first read can find none yet. */
const devtoolsActivePort = async (profile: string): Promise<string> => {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      return await readFile(join(profile, "DevToolsActivePort"), "utf8");
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
};

/**
 * A Chromium reachable only through its DevTools websocket, as a cloud browser is. The test keeps
 * its own (pipe) connection to the same browser to set up pages and look at them afterwards.
 */
const devtoolsBrowser = async (args: readonly string[] = []) => {
  const directory = await mkdtemp(join(tmpdir(), "pomerado-cdp-"));
  const context = await chromium.launchPersistentContext(join(directory, "profile"), {
    headless: true,
    args: ["--remote-debugging-port=0", ...args],
  });
  const [port, path] = (await devtoolsActivePort(join(directory, "profile"))).split("\n");
  if (!port || !path) throw new Error("Missing DevTools endpoint");
  const page = context.pages()[0] ?? (await context.newPage());
  return {
    url: `ws://127.0.0.1:${port}${path}`,
    context,
    page,
    close: async () => {
      await context.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
};

const targetIdOf = async (context: BrowserContext, page: Page) => {
  const session = await context.newCDPSession(page);
  const { targetInfo } = await session.send("Target.getTargetInfo");
  await session.detach();
  return targetInfo.targetId;
};

const title = (executor: PlaywrightExecutor) =>
  Effect.runPromise(executor.execute("return await page.title();", 2));

test("CDP attach drives the browser's existing page instead of opening its own", async () => {
  const browser = await devtoolsBrowser();
  try {
    await browser.page.setContent("<title>Existing page</title>");
    const targetId = await targetIdOf(browser.context, browser.page);
    const seen = await native(
      async (executor) => ({ targetId: executor.targetId, title: await title(executor) }),
      { cdp: { url: browser.url } },
    );
    expect(seen).toEqual({ targetId, title: "Existing page" });
    expect(browser.context.pages()).toHaveLength(1);
  } finally {
    await browser.close();
  }
});

test("CDP attach drives the page its target id names", async () => {
  const browser = await devtoolsBrowser();
  try {
    await browser.page.setContent("<title>First page</title>");
    const second = await browser.context.newPage();
    await second.setContent("<title>Second page</title>");
    const targetId = await targetIdOf(browser.context, second);
    expect(await native(title, { cdp: { url: browser.url, targetId } })).toBe("Second page");
  } finally {
    await browser.close();
  }
});

test("CDP attach leaves a native dialog open for the browser's owner to answer", async () => {
  const browser = await devtoolsBrowser();
  try {
    const shown = browser.page.waitForEvent("dialog");
    const confirmed = await native(
      async () => {
        const answer = browser.page.evaluate(() => confirm("Delete it?"));
        const dialog = await shown;
        // Playwright answers a dialog no listener takes within milliseconds.
        await new Promise((resolve) => setTimeout(resolve, 500));
        await dialog.accept();
        return await answer;
      },
      { cdp: { url: browser.url }, library: "patchright" },
    );
    expect(confirmed).toBe(true);
  } finally {
    await browser.close();
  }
});

test("a warm spare worker attaches the next executor to that executor's own browser", async () => {
  const first = await devtoolsBrowser();
  const second = await devtoolsBrowser();
  try {
    await first.page.setContent("<title>First browser</title>");
    await second.page.setContent("<title>Second browser</title>");
    const otherPage = await second.context.newPage();
    await otherPage.setContent("<title>Second browser, its other page</title>");
    const targetId = await targetIdOf(second.context, otherPage);
    const warm = { library: "patchright", warmSpare: true } as const;
    // The first open leaves a spare loaded; the next two take one each, with their own options.
    expect(await native(title, { ...warm, cdp: { url: first.url } })).toBe("First browser");
    expect(await native(title, { ...warm, cdp: { url: second.url, targetId } })).toBe(
      "Second browser, its other page",
    );
    expect(await native(title, { ...warm, cdp: { url: first.url } })).toBe("First browser");
  } finally {
    await first.close();
    await second.close();
  }
});

test("an executor opened with warmSpare runs on the worker the last open left, and leaves another", async () => {
  const browser = await devtoolsBrowser();
  // Every worker thread this process starts from here on, and which of them have exited.
  const started: Worker[] = [];
  const exited = new Set<Worker>();
  const onStart = (message: unknown) => {
    const { worker } = message as { readonly worker: Worker };
    started.push(worker);
    worker.once("exit", () => exited.add(worker));
  };
  const running = () => started.filter((worker) => !exited.has(worker));
  subscribe("worker_threads", onStart);
  try {
    await browser.page.setContent("<title>Warm page</title>");
    // Another library than the other spare test's, so a spare it left in this process isn't taken.
    const warm = { library: "playwright", warmSpare: true, cdp: { url: browser.url } } as const;
    expect(await native(title, warm)).toBe("Warm page");
    // The executor's own worker ended with it; the spare it started waits for the next open.
    const left = running();
    expect(left).toHaveLength(1);
    const before = started.length;
    expect(await native(title, warm)).toBe("Warm page");
    // The next open started only the spare's replacement: it ran on the spare, which ended with it.
    const replacements = started.slice(before);
    expect(replacements).toHaveLength(1);
    expect(exited.has(left[0]!)).toBe(true);
    expect(running()).toStrictEqual(replacements);
  } finally {
    unsubscribe("worker_threads", onStart);
    await Promise.all(running().map((worker) => worker.terminate()));
    await browser.close();
  }
});

test("an executor's worker thread runs under the young generation limit it is opened with", async () => {
  const browser = await devtoolsBrowser();
  // Every worker thread this process starts from here on, and which of them have exited.
  const started: Worker[] = [];
  const exited = new Set<Worker>();
  const onStart = (message: unknown) => {
    const { worker } = message as { readonly worker: Worker };
    started.push(worker);
    worker.once("exit", () => exited.add(worker));
  };
  const running = () => started.filter((worker) => !exited.has(worker));
  const limits = (workers: readonly Worker[]) =>
    workers.map((worker) => worker.resourceLimits?.maxYoungGenerationSizeMb);
  const titleAndLimits = async (executor: PlaywrightExecutor) => [
    await title(executor),
    limits(running()),
  ];
  subscribe("worker_threads", onStart);
  try {
    await browser.page.setContent("<title>Capped page</title>");
    const cdp = { url: browser.url } as const;
    expect(await native(titleAndLimits, { cdp, workerYoungGenerationMb: 8 })).toStrictEqual([
      "Capped page",
      [8],
    ]);
    // Without the option, the engine's own default.
    const [, unset] = await native(titleAndLimits, { cdp });
    expect(unset).toHaveLength(1);
    expect(unset).not.toContain(8);
  } finally {
    unsubscribe("worker_threads", onStart);
    await Promise.all(running().map((worker) => worker.terminate()));
    await browser.close();
  }
});

test("a warm spare serves only an executor opened with its young generation limit", async () => {
  const browser = await devtoolsBrowser();
  const started: Worker[] = [];
  const exited = new Set<Worker>();
  // Each worker's limit, read once it runs: an exited worker reports none.
  const limitOf = new Map<Worker, number | undefined>();
  const onStart = (message: unknown) => {
    const { worker } = message as { readonly worker: Worker };
    started.push(worker);
    worker.once("online", () =>
      limitOf.set(worker, worker.resourceLimits?.maxYoungGenerationSizeMb),
    );
    worker.once("exit", () => exited.add(worker));
  };
  const running = () => started.filter((worker) => !exited.has(worker));
  const limits = (workers: readonly Worker[]) => workers.map((worker) => limitOf.get(worker));
  subscribe("worker_threads", onStart);
  try {
    await browser.page.setContent("<title>Warm capped page</title>");
    // Another library than the plain warm spare test's, so a spare it left isn't in play.
    const warm = { cdp: { url: browser.url }, library: "patchright", warmSpare: true } as const;
    expect(await native(title, { ...warm, workerYoungGenerationMb: 8 })).toBe("Warm capped page");
    // The spare the open left runs under the same limit, and the next open with it takes it.
    const [spare] = running();
    await expect.poll(() => limits(running())).toStrictEqual([8]);
    expect(await native(title, { ...warm, workerYoungGenerationMb: 8 })).toBe("Warm capped page");
    await expect.poll(() => exited.has(spare!)).toBe(true);
    // An open with another limit ends the spare left for 8 unused, runs on a worker of its own
    // under its limit, and leaves a spare under that limit.
    const [left] = running();
    const before = started.length;
    expect(await native(title, { ...warm, workerYoungGenerationMb: 16 })).toBe("Warm capped page");
    await expect.poll(() => exited.has(left!)).toBe(true);
    await expect.poll(() => limits(started.slice(before))).toStrictEqual([16, 16]);
    await expect.poll(() => limits(running())).toStrictEqual([16]);
  } finally {
    unsubscribe("worker_threads", onStart);
    await Promise.all(running().map((worker) => worker.terminate()));
    await browser.close();
  }
});

test("an executor refuses a young generation limit that is no whole number of MiB from 1 to 1024", async () => {
  for (const workerYoungGenerationMb of [0, 1.5, 1025])
    await expect(native(title, { workerYoungGenerationMb })).rejects.toThrow(
      "workerYoungGenerationMb must be an integer from 1 to 1024",
    );
});

/**
 * Every worker thread the process starts from here on, in order, and a log of each start and of
 * each worker's ready and loaded messages, as `start 0` or `ready 0`. `onStart` sees each worker.
 * The log's listener is the worker's first, so it records a message before the executor acts on it.
 */
const watchWorkers = (onStart: (worker: Worker) => void = () => undefined) => {
  const started: Worker[] = [];
  const exited = new Set<Worker>();
  const log: string[] = [];
  const subscriber = (message: unknown) => {
    const { worker } = message as { readonly worker: Worker };
    const index = started.push(worker) - 1;
    log.push(`start ${index}`);
    worker.on("message", (reply: unknown) => {
      const kind = (reply as { readonly kind?: unknown }).kind;
      if (kind === "ready" || kind === "loaded") log.push(`${kind} ${index}`);
    });
    worker.once("exit", () => exited.add(worker));
    onStart(worker);
  };
  subscribe("worker_threads", subscriber);
  const running = () => started.filter((worker) => !exited.has(worker));
  return {
    started,
    log,
    stop: async () => {
      unsubscribe("worker_threads", subscriber);
      await Promise.all(running().map((worker) => worker.terminate()));
    },
  };
};

// Each test below uses a young generation limit no other test uses, so a spare another test left
// in this process is never taken, and every worker it starts is ended before it finishes.

test("a warm open starts the next spare only once its own worker is ready", async () => {
  const browser = await devtoolsBrowser();
  const workers = watchWorkers();
  try {
    await browser.page.setContent("<title>Ready page</title>");
    const warm = {
      cdp: { url: browser.url },
      library: "playwright",
      warmSpare: true,
      workerYoungGenerationMb: 12,
    } as const;
    expect(await native(title, warm)).toBe("Ready page");
    expect(await native(title, warm)).toBe("Ready page");
    // The first open starts its own worker and, once that is ready, a spare. The second runs on the
    // spare and starts the next one once the spare is ready.
    expect(workers.log.filter((entry) => !entry.startsWith("loaded"))).toStrictEqual([
      "start 0",
      "ready 0",
      "start 1",
      "ready 1",
      "start 2",
    ]);
  } finally {
    await workers.stop();
    await browser.close();
  }
});

test("a warm open that fails starts no spare", async () => {
  // A port nothing listens on: the worker loads its library, then fails to connect.
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  const workers = watchWorkers();
  try {
    await expect(
      native(title, {
        cdp: { url: `ws://127.0.0.1:${port}/devtools/browser/none` },
        library: "playwright",
        warmSpare: true,
        workerYoungGenerationMb: 14,
      }),
    ).rejects.toThrow();
    expect(workers.log.filter((entry) => entry.startsWith("start"))).toStrictEqual(["start 0"]);
  } finally {
    await workers.stop();
  }
});

test("prewarmPlaywrightSpare starts one spare, resolves once its library loaded, and the next open runs on it", async () => {
  const browser = await devtoolsBrowser();
  const workers = watchWorkers();
  try {
    await browser.page.setContent("<title>Prewarmed page</title>");
    const prewarm = prewarmPlaywrightSpare({ library: "playwright", workerYoungGenerationMb: 18 });
    // A call interrupted while the spare loads leaves it loading, and a call made meanwhile starts
    // nothing and resolves once that same spare's library has loaded.
    const interrupted = Effect.runFork(prewarm);
    const waiting = Effect.runPromise(prewarm);
    await Effect.runPromise(Fiber.interrupt(interrupted));
    await waiting;
    expect(workers.log).toStrictEqual(["start 0", "loaded 0"]);
    // With the spare loaded, another call starts nothing.
    await Effect.runPromise(prewarm);
    expect(workers.log).toStrictEqual(["start 0", "loaded 0"]);
    // An open with the same library and limit runs on the spare and starts no worker.
    expect(
      await native(title, {
        cdp: { url: browser.url },
        library: "playwright",
        workerYoungGenerationMb: 18,
      }),
    ).toBe("Prewarmed page");
    expect(workers.log).toStrictEqual(["start 0", "loaded 0", "ready 0"]);
  } finally {
    await workers.stop();
    await browser.close();
  }
});

test("prewarmPlaywrightSpare fails when its spare ends before its library loads, and leaves no spare", async () => {
  // Ends each spare as soon as it starts, before its library can load, as one whose load fails
  // exits.
  let ending = true;
  const workers = watchWorkers((worker) => {
    if (ending) void worker.terminate();
  });
  try {
    const prewarm = prewarmPlaywrightSpare({ library: "playwright", workerYoungGenerationMb: 22 });
    await expect(Effect.runPromise(prewarm)).rejects.toThrow("before its library loaded");
    // The ended spare is gone, so the next call starts another, which loads.
    ending = false;
    await Effect.runPromise(prewarm);
    expect(workers.log).toStrictEqual(["start 0", "start 1", "loaded 1"]);
  } finally {
    await workers.stop();
  }
});

test("awaiting prewarmPlaywrightSpare keeps the process running until the spare loads, and an interrupted wait doesn't", async () => {
  // The spare is the process's only handle. An interrupted wait must leave it unreferenced, and an
  // awaited one must hold the process until the load, then let it exit.
  const script = `import { Effect, Fiber } from 'effect';
import { prewarmPlaywrightSpare } from './dist/typescript/src/execution/playwright-execute.js';
const prewarm = prewarmPlaywrightSpare({ library: 'playwright', workerYoungGenerationMb: 26 });
await Effect.runPromise(Fiber.interrupt(Effect.runFork(prewarm)));
await Effect.runPromise(prewarm);
console.log('loaded');`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: { PATH: process.env["PATH"] ?? "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let errors = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    errors += chunk.toString();
  });
  // A spare left referenced keeps the child waiting for an executor that never comes.
  const timer = setTimeout(() => child.kill(), 15_000);
  try {
    const [code, signal]: readonly unknown[] = await once(child, "close");
    expect({ code, signal, output }, errors).toStrictEqual({
      code: 0,
      signal: null,
      output: "loaded\n",
    });
  } finally {
    clearTimeout(timer);
  }
});

test("prewarmPlaywrightSpare refuses an unknown library or a limit outside 1 to 1024 MiB", async () => {
  await expect(
    Effect.runPromise(prewarmPlaywrightSpare({ workerYoungGenerationMb: 0 })),
  ).rejects.toThrow("workerYoungGenerationMb must be an integer from 1 to 1024");
  await expect(
    Effect.runPromise(
      prewarmPlaywrightSpare({ library: "chromium" as unknown as PlaywrightLibrary }),
    ),
  ).rejects.toThrow("library must be playwright or patchright");
});

test("CDP attach refuses a target id the browser doesn't have", async () => {
  const browser = await devtoolsBrowser();
  try {
    await expect(
      native(title, { cdp: { url: browser.url, targetId: "0123456789ABCDEF" } }),
    ).rejects.toThrow("CDP target not found");
  } finally {
    await browser.close();
  }
});

test("CDP attach refuses a page another client's context holds", async () => {
  const browser = await devtoolsBrowser();
  const other = await chromium.connectOverCDP(browser.url);
  try {
    const isolated = await other.newContext();
    const page = await isolated.newPage();
    const targetId = await targetIdOf(isolated, page);
    await expect(native(title, { cdp: { url: browser.url, targetId } })).rejects.toThrow(
      "CDP target not found",
    );
  } finally {
    await other.close();
    await browser.close();
  }
});

test("closing a CDP executor leaves the browser's page and drops the contexts its scripts made", async () => {
  const browser = await devtoolsBrowser();
  try {
    await browser.page.setContent("<title>Kept page</title>");
    const made = await native(
      (executor) =>
        Effect.runPromise(
          executor.execute(
            `const made = await browser.newContext();
            const page = await made.newPage();
            const session = await made.newCDPSession(page);
            const { targetInfo } = await session.send('Target.getTargetInfo');
            return targetInfo.browserContextId;`,
            2,
          ),
        ),
      { cdp: { url: browser.url } },
    );
    expect(await browser.page.title()).toBe("Kept page");
    const observer = await chromium.connectOverCDP(browser.url);
    try {
      const session = await observer.newBrowserCDPSession();
      await expect
        .poll(
          async () =>
            (await session.send("Target.getBrowserContexts")).browserContextIds.includes(
              String(made),
            ),
          { timeout: 1_000 },
        )
        .toBe(false);
    } finally {
      await observer.close();
    }
  } finally {
    await browser.close();
  }
});

test("a CDP browser that goes away fails the call it was running and every later one", async () => {
  const browser = await devtoolsBrowser();
  let closed = false;
  try {
    await native(
      async (executor) => {
        const pending = Effect.runPromise(
          executor.execute("await new Promise(resolve => setTimeout(resolve, 10000));", 5),
        ).then(
          () => undefined,
          (error: unknown) => error,
        );
        await browser.close();
        closed = true;
        expect(String(await pending)).toContain("disconnected; completion uncertain");
        await expect(title(executor)).rejects.toThrow("invalidated");
      },
      { cdp: { url: browser.url } },
    );
  } finally {
    if (!closed) await browser.close();
  }
});

test("a CDP executor can't also take a Playwright endpoint", async () => {
  await expect(
    native(title, { endpoint: "ws://127.0.0.1:9/never", cdp: { url: "ws://127.0.0.1:9/never" } }),
  ).rejects.toThrow("endpoint and cdp cannot both be set");
});

test("unchanged authored operations run on a CDP-attached page", async () => {
  const browser = await devtoolsBrowser();
  try {
    const site = "https://example.test";
    await browser.page.route(`${site}/**`, (route) =>
      route.fulfill({ contentType: "text/html", body: "<h1>Invoices</h1>" }),
    );
    await browser.page.goto(site);
    const heading = await native(
      async (executor) => {
        const journal = await Effect.runPromise(makeEffectJournal);
        const execution = {
          deadline: Deadline.after(2_000),
          journal,
          events: { emit: () => Effect.void },
          capture: { start: Effect.void, finish: Effect.void },
        };
        return Effect.runPromise(
          Effect.scoped(
            executeKernelOperation(
              invoiceHeading,
              {},
              {
                kernel: makeKernelCompatibility(executor.sessionId, executor.executeResponse),
                sessionId: executor.sessionId,
                siteOrigin: site,
              },
            ).pipe(Effect.provideService(ExecutionContext, execution)),
          ),
        );
      },
      { cdp: { url: browser.url } },
    );
    expect(heading).toEqual({ heading: "Invoices" });
  } finally {
    await browser.close();
  }
});

test("CDP attach runs on Patchright when asked", async () => {
  const browser = await devtoolsBrowser();
  try {
    await browser.page.setContent("<title>Existing page</title>");
    expect(await native(title, { cdp: { url: browser.url }, library: "patchright" })).toBe(
      "Existing page",
    );
  } finally {
    await browser.close();
  }
});

test("an unanswered CDP command is visible at the executor deadline", async () => {
  const browser = await devtoolsBrowser();
  try {
    const phases: NativeCallPhase[] = [];
    await expect(
      native(
        (executor) =>
          Effect.runPromise(
            executor.executeResponse(
              "await page.evaluate(() => new Promise(() => {}));",
              1,
              undefined,
              (phase) => phases.push(phase),
            ),
          ),
        { cdp: { url: browser.url }, library: "patchright" },
      ),
    ).rejects.toThrow("Native browser execution timed out");
    const timeout = phases.find((phase) => phase.phase === "timed_out");
    expect(timeout?.method).toMatch(/^Runtime\.(evaluate|callFunctionOn)$/u);
    expect(timeout?.outstandingMs).toBeGreaterThan(0);
  } finally {
    await browser.close();
  }
});

test("a timeout with grace distinguishes an unanswered command from a script-only wait", async () => {
  const browser = await devtoolsBrowser();
  try {
    const run = async (code: string) => {
      const phases: NativeCallPhase[] = [];
      const response = await native(
        (executor) =>
          Effect.runPromise(executor.executeResponse(code, 1, 1, (phase) => phases.push(phase))),
        { cdp: { url: browser.url }, library: "patchright" },
      );
      expect(response.timedOut).toBe(true);
      const timeout = phases.find(
        (phase) => phase.phase === "worker_replied" && phase.result === "timeout",
      );
      expect(timeout).toBeDefined();
      return { phases, timeout };
    };
    const blocked = await run(
      "await page.title(); await page.evaluate(() => new Promise(() => {}));",
    );
    expect(blocked.timeout?.method).toMatch(/^Runtime\.(evaluate|callFunctionOn)$/u);
    expect(blocked.timeout?.outstandingMs).toBeGreaterThan(0);
    const idle = await run("await new Promise(() => {});");
    expect(idle.timeout?.method).toBeUndefined();
    expect(idle.timeout?.outstandingMs).toBeUndefined();
    expect(idle.phases.some((phase) => phase.phase === "first_cdp_sent")).toBe(false);
  } finally {
    await browser.close();
  }
});

test("a host whose files live on the browser's own machine sets a file input in a cross-site frame's shadow root by that path, past Playwright's 50 MB transfer cap", async () => {
  const site = await startFileSite();
  const outer = await startFileSite({ frame: `${site.url}shadow-drop` });
  // The outer page is another site, so Chromium renders the site's frame in its own process.
  const browser = await devtoolsBrowser([
    "--site-per-process",
    "--host-resolver-rules=MAP outer.test 127.0.0.1",
  ]);
  const directory = await mkdtemp(join(tmpdir(), "pomerado-browser-files-"));
  // Over Playwright's 50 MB cap for bytes it reads itself and sends to a browser elsewhere.
  const bytes = new Uint8Array(51 * 1024 * 1024);
  bytes.set(new TextEncoder().encode("%PDF-1.7\n"));
  const written: string[] = [];
  const hook: FileHostHook = {
    open: () =>
      Effect.succeed({
        name: "scan.pdf",
        media_type: "application/pdf",
        size: bytes.byteLength,
        read: Effect.succeed(bytes),
      }),
    writeToBrowser: (file) =>
      Effect.promise(async () => {
        const path = join(await mkdtemp(join(directory, "placed-")), file.name);
        await writeFile(path, file.bytes);
        written.push(path);
        return path;
      }),
    placeByBrowserPath: true,
    armDownloads: () => Effect.die("No capture here"),
    takeDownload: () => Effect.die("No capture here"),
    keep: () => Effect.die("No capture here"),
  };
  try {
    await browser.page.goto(outer.url.replace("127.0.0.1", "outer.test"));
    await browser.page.frameLocator("iframe").locator("input[type=file]").waitFor({ state: "attached" });
    // The site's frame has its own DevTools target, apart from the page's.
    const siteFrame = browser.page.frames().find((frame) => frame.url().endsWith("/shadow-drop"));
    if (siteFrame === undefined) throw new Error("No site frame");
    await (await browser.context.newCDPSession(siteFrame)).detach();
    const placed = await native(
      (executor) =>
        Effect.runPromise(
          makeRunFiles({
            hook,
            execute: executor.executeResponse,
            siteOrigin: new URL(site.url).origin,
            resolve: (reference) => reference,
            limits: { fileBytes: 64 * 1024 * 1024, runFiles: 1, runBytes: 64 * 1024 * 1024 },
          }).pipe(
            Effect.flatMap((files) =>
              files.place({
                reference: "scan",
                field: { selector: "iframe >> internal:control=enter-frame >> input[type=file]" },
                timeoutSec: 20,
              }),
            ),
          ),
        ),
      { cdp: { url: browser.url } },
    );
    expect(placed).toEqual({ name: "scan.pdf", media_type: "application/pdf", size: bytes.byteLength });
    expect(written).toHaveLength(1);
    // The page's own change handler sent what the browser read at that path.
    await expect
      .poll(() => site.received, { timeout: 20_000 })
      .toEqual([
        {
          name: "scan.pdf",
          size: bytes.byteLength,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      ]);
    // The marker the placement used to find the input is gone.
    expect(
      await browser.page
        .frameLocator("iframe")
        .locator("input[type=file]")
        .evaluate((node) => node.getAttributeNames()),
    ).toEqual(["type"]);
  } finally {
    await browser.close();
    await outer.close();
    await site.close();
    await rm(directory, { recursive: true, force: true });
  }
});
