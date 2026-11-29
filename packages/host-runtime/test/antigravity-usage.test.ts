import { describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AntigravityUsageReader,
  antigravityCliHome,
  parseAntigravityUsage,
  readAntigravityLogin,
} from "../src/rly0-agents/antigravity-usage.js";

/** Shape captured from `agy --print=/usage --output-format stream-json` (CLI v1.1.22). */
const USAGE_LINE = JSON.stringify({
  event: "command_result",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              remaining_fraction: 0.75,
              reset_time: "2026-09-01T03:17:57Z",
            },
            {
              id: "gemini-5h",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "2026-08-31T19:38:13Z",
            },
          ],
        },
        { name: "Claude and GPT models", buckets: [{ window: "weekly", remaining_fraction: 0.5 }] },
      ],
    },
  },
});

describe("Antigravity /usage", () => {
  it("shows a persisted historical observation without discovery or CLI, then clears it on logout", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "rly0-agy-cache-"));
    const snapshotPath = path.join(root, "usage.json");
    try {
      const options = {
        environment: async () => ({ PATH: "C:\\bin" }),
        platform: "win32" as const,
        fileExists: () => true,
        snapshotPath,
      };
      const reader = new AntigravityUsageReader({
        ...options,
        now: () => 5_000_000,
        run: async () => ({
          code: 0,
          stdout: USAGE_LINE,
          stderr: "SYNTHETIC_SECRET",
          timedOut: false,
        }),
      });
      const observed = await reader.refresh();
      const environment = vi.fn(async () => new Promise<NodeJS.ProcessEnv>(() => {}));
      const run = vi.fn();
      const reopened = new AntigravityUsageReader({
        ...options,
        environment,
        run,
        now: () => 90_000_000,
      });
      expect(await reopened.cached()).toMatchObject({
        usage: observed.usage,
        observationOnly: true,
      });
      expect(environment).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(await fs.readFile(snapshotPath, "utf8")).not.toContain("SYNTHETIC_SECRET");
      const signedOut = new AntigravityUsageReader({
        ...options,
        run: async () => ({ code: 1, stdout: "", stderr: "Please sign in", timedOut: false }),
      });
      expect((await signedOut.refresh()).usage).toBeUndefined();
      expect((await new AntigravityUsageReader(options).cached()).usage).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("stops showing a saved reading once every window has reset", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "rly0-agy-expired-"));
    const snapshotPath = path.join(root, "usage.json");
    try {
      const windows = [
        { kind: "secondary", label: "Gemini Models · 每周额度", usedPercent: 0, resetsAt: 2_000 },
        { kind: "secondary", label: "Claude · 每周额度", usedPercent: 3.5, resetsAt: 3_000 },
      ];
      await fs.writeFile(
        snapshotPath,
        JSON.stringify({ usage: { windows, fetchedAt: 1_000 }, checkedAt: 1_000 }),
      );
      const reader = (nowSeconds: number) =>
        new AntigravityUsageReader({
          environment: async () => ({}),
          snapshotPath,
          now: () => nowSeconds * 1000,
        });
      // One window still ahead: the reading is still worth showing.
      expect((await reader(2_500).cached()).usage?.windows).toHaveLength(2);
      // Both have passed: nothing to show, but the last check time stays.
      expect(await reader(3_000).cached()).toEqual({ checkedAt: 1_000 });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("reads every bucket as a consumed-side window", () => {
    const usage = parseAntigravityUsage(`noise\n${USAGE_LINE}\n`, 1_000_000);
    expect(usage?.fetchedAt).toBe(1000);
    expect(usage?.windows).toEqual([
      expect.objectContaining({
        kind: "secondary",
        label: "Gemini Models · 每周额度",
        usedPercent: 25,
      }),
      expect.objectContaining({
        kind: "primary",
        label: "Gemini Models · 5 小时额度",
        usedPercent: 0,
      }),
      {
        kind: "secondary",
        label: "Claude and GPT models · 每周额度",
        usedPercent: 50,
        windowSeconds: 604800,
      },
    ]);
    expect(usage?.windows[0]?.resetsAt).toBe(Math.floor(Date.parse("2026-09-01T03:17:57Z") / 1000));
    expect(parseAntigravityUsage('{"event":"result"}', 1)).toBeNull();
  });

  it("runs agy only on request, keeps the last numbers, and drops them when signed out", async () => {
    let output = { code: 0 as number | null, stdout: USAGE_LINE, stderr: "", timedOut: false };
    const run = vi.fn(async () => output);
    const reader = new AntigravityUsageReader({
      environment: async () => ({ PATH: "C:\\bin" }),
      platform: "win32",
      run,
      fileExists: () => true,
      now: () => 5_000_000,
    });
    expect(await reader.status()).toEqual({ installed: true });
    expect(run).not.toHaveBeenCalled();
    const ok = await reader.refresh();
    expect(ok.usage?.windows).toHaveLength(3);
    output = { code: null, stdout: "", stderr: "", timedOut: true };
    const timeout = await reader.refresh();
    expect(timeout).toMatchObject({ error: "TIMEOUT", usage: ok.usage });
    output = { code: 1, stdout: "", stderr: "Please sign in to continue", timedOut: false };
    const out = await reader.refresh();
    expect(out.error).toBe("ANTIGRAVITY_NOT_LOGGED_IN");
    expect(out.usage).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("says when agy is not installed, without running anything", async () => {
    const run = vi.fn();
    const reader = new AntigravityUsageReader({
      environment: async () => ({ PATH: "" }),
      platform: "win32",
      run,
      fileExists: () => false,
    });
    expect(await reader.refresh()).toEqual({ installed: false });
    expect(run).not.toHaveBeenCalled();
  });

  describe("login kind", () => {
    /** An agy data folder as CLI 1.5.20 leaves it; no credential is ever written there. */
    async function agyHome(method: string | null, gcp?: Record<string, unknown>) {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), "rly0-agy-home-"));
      await fs.mkdir(path.join(home, "cache"), { recursive: true });
      if (method !== null)
        await fs.writeFile(
          path.join(home, "cache", "onboarding.json"),
          JSON.stringify({ onboardingComplete: true, previousAuthMethod: method }),
        );
      await fs.writeFile(
        path.join(home, "settings.json"),
        JSON.stringify({ model: "Gemini 4 Carbon", ...(gcp ? { gcp } : {}) }),
      );
      return home;
    }

    it("finds agy's folder under the user's home", () => {
      expect(antigravityCliHome({ HOME: "/Users/a" }, "darwin")).toBe(
        path.join("/Users/a", ".gemini", "antigravity-cli"),
      );
      expect(antigravityCliHome({ USERPROFILE: "C:\\Users\\a", HOME: "/x" }, "win32")).toBe(
        path.join("C:\\Users\\a", ".gemini", "antigravity-cli"),
      );
    });

    it("reads a Google Cloud project login with its project and region only", async () => {
      const home = await agyHome("gcp", { project: "cs-project-eup42jxr", location: "global" });
      try {
        expect(await readAntigravityLogin(home)).toEqual({
          method: "gcp",
          project: "cs-project-eup42jxr",
          location: "global",
        });
      } finally {
        await fs.rm(home, { recursive: true, force: true });
      }
    });

    it("keeps a consumer login, and treats a missing or odd record as unknown", async () => {
      const consumer = await agyHome("consumer", { project: "left-over-1", location: "global" });
      const missing = await agyHome(null);
      const odd = await agyHome("gcp", { project: "<script>", location: 7 });
      const other = await agyHome("something-new");
      try {
        expect(await readAntigravityLogin(consumer)).toEqual({ method: "consumer" });
        expect(await readAntigravityLogin(missing)).toBeUndefined();
        expect(await readAntigravityLogin(other)).toBeUndefined();
        expect(await readAntigravityLogin(odd)).toEqual({ method: "gcp" });
        expect(await readAntigravityLogin(path.join(missing, "nope"))).toBeUndefined();
      } finally {
        for (const dir of [consumer, missing, odd, other])
          await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it("pay-as-you-go: no quota read, the old account's numbers and error are dropped", async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "rly0-agy-cache-"));
      const snapshotPath = path.join(root, "usage.json");
      const home = await agyHome("consumer");
      try {
        const run = vi.fn(async () => ({
          code: 0,
          stdout: USAGE_LINE,
          stderr: "",
          timedOut: false,
        }));
        const options = {
          environment: async () => ({ PATH: "/bin" }),
          platform: "darwin" as const,
          fileExists: () => true,
          now: () => 5_000_000,
          snapshotPath,
          antigravityHome: home,
          run,
        };
        // Consumer login: exactly as before, plus the login kind.
        const consumer = await new AntigravityUsageReader(options).refresh();
        expect(consumer.usage?.windows).toHaveLength(3);
        expect(consumer.login).toEqual({ method: "consumer" });
        expect(run).toHaveBeenCalledTimes(1);

        // The user switches agy to a Google Cloud project (pay as you go).
        await fs.writeFile(
          path.join(home, "cache", "onboarding.json"),
          JSON.stringify({ previousAuthMethod: "gcp" }),
        );
        await fs.writeFile(
          path.join(home, "settings.json"),
          JSON.stringify({ gcp: { project: "cs-project-eup42jxr", location: "global" } }),
        );
        const login = { method: "gcp", project: "cs-project-eup42jxr", location: "global" };
        const reopened = new AntigravityUsageReader(options);
        const cached = await reopened.cached();
        expect(cached).toMatchObject({ login });
        expect(cached.usage).toBeUndefined();
        expect(cached.observationOnly).toBeUndefined();
        const status = await reopened.status();
        expect(status).toMatchObject({ installed: true, login });
        expect(status.usage).toBeUndefined();
        const refreshed = await reopened.refresh();
        expect(refreshed).toMatchObject({ installed: true, login });
        expect(refreshed.usage).toBeUndefined();
        expect(refreshed.error).toBeUndefined();
        expect(run).toHaveBeenCalledTimes(1);
        // Nor do the old numbers come back from disk later.
        expect(JSON.parse(await fs.readFile(snapshotPath, "utf8")).usage).toBeUndefined();
      } finally {
        await fs.rm(root, { recursive: true, force: true });
        await fs.rm(home, { recursive: true, force: true });
      }
    });
  });
});
