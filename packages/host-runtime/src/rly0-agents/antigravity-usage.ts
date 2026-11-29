import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { writePrivateQuotaCache } from "../rly0-maintenance/private-quota-cache.js";

import { commandExists } from "./claude-code-auth.js";

/**
 * The quota of whoever Antigravity is signed in with now, from the CLI's own `/usage` command
 * (`agy --print=/usage --output-format stream-json`), as the Antigravity adapter reads it. The
 * login itself lives in the operating system's keyring entry shared by the Antigravity App, CLI
 * and IDE extensions; the Hub never reads, copies or switches it (see
 * docs/harnesses/antigravity/multi-account-research.md). Read only on request: an unsigned agy
 * may start its own sign-in.
 *
 * Which kind of login agy uses is read from its own files, never from the credential: the CLI
 * records the method it signed in with (`cache/onboarding.json` → `previousAuthMethod`, the same
 * value cli.log prints as `applyAuthResult: … authMethod=…`) and, for a Google Cloud project, the
 * project and region it chose (`settings.json` → `gcp.project` / `gcp.location`). A Google Cloud
 * project is Vertex AI billed pay-as-you-go: it has no quota, and `/usage` answers with no groups.
 */
export interface AntigravityLogin {
  /** `gcp`: a Google Cloud project, pay-as-you-go. `consumer`: a Google account's own quota. */
  method: "gcp" | "consumer";
  project?: string;
  location?: string;
}
export interface AntigravityUsageWindow {
  kind: "primary" | "secondary" | "other";
  label: string;
  usedPercent: number;
  resetsAt?: number;
  windowSeconds?: number;
}
export interface AntigravityUsage {
  windows: AntigravityUsageWindow[];
  /** Unix seconds. */
  fetchedAt: number;
}
export interface AntigravityUsageStatus {
  installed: boolean;
  usage?: AntigravityUsage;
  /** Why the last read failed: ANTIGRAVITY_NOT_LOGGED_IN, TIMEOUT, USAGE_BAD_RESPONSE, … */
  error?: string;
  checkedAt?: number;
  /** Historical observation, not proof of who is signed in now. */
  observationOnly?: boolean;
  cacheError?: string;
  /** How agy is signed in, when its files say so. */
  login?: AntigravityLogin;
}

export type AntigravityUsageRunner = (
  environment: NodeJS.ProcessEnv,
) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>;

const ARGS = ["--print=/usage", "--output-format", "stream-json"] as const;
const TIMEOUT_MS = 20_000;
const cachedUsageSchema = z
  .object({
    windows: z
      .array(
        z
          .object({
            kind: z.enum(["primary", "secondary", "other"]),
            label: z.string().max(100),
            usedPercent: z.number().finite().min(0).max(100),
            resetsAt: z.number().int().nonnegative().optional(),
            windowSeconds: z.number().int().nonnegative().optional(),
          })
          .strict(),
      )
      .min(1)
      .max(300),
    fetchedAt: z.number().int().nonnegative(),
  })
  .strict();
const cachedStatusSchema = z
  .object({
    usage: cachedUsageSchema.optional(),
    checkedAt: z.number().int().nonnegative().optional(),
  })
  .strict();

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** agy's data folder: `~/.gemini/antigravity-cli` on every platform. */
export function antigravityCliHome(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  const home = (platform === "win32" ? environment.USERPROFILE : environment.HOME) || os.homedir();
  return path.join(home, ".gemini", "antigravity-cli");
}

async function readSmallJson(file: string): Promise<unknown> {
  try {
    const text = await fs.readFile(file, "utf8");
    return text.length > 64 * 1024 ? null : (JSON.parse(text) as unknown);
  } catch {
    return null;
  }
}

/**
 * The login method agy last signed in with, plus the Google Cloud project and region for a
 * project login. Only these named, non-secret fields are read; anything unexpected is unknown.
 */
export async function readAntigravityLogin(home: string): Promise<AntigravityLogin | undefined> {
  const onboarding = await readSmallJson(path.join(home, "cache", "onboarding.json"));
  const method = record(onboarding) ? onboarding.previousAuthMethod : undefined;
  if (method === "consumer") return { method: "consumer" };
  if (method !== "gcp") return undefined;
  const settings = await readSmallJson(path.join(home, "settings.json"));
  const gcp = record(settings) && record(settings.gcp) ? settings.gcp : {};
  const project =
    typeof gcp.project === "string" && /^[a-z][a-z0-9-]{4,62}$/u.test(gcp.project)
      ? gcp.project
      : undefined;
  const location =
    typeof gcp.location === "string" && /^[a-z0-9-]{1,40}$/u.test(gcp.location)
      ? gcp.location
      : undefined;
  return {
    method: "gcp",
    ...(project ? { project } : {}),
    ...(location ? { location } : {}),
  };
}

/** One window per `/usage` bucket, consumed side (the CLI reports `remaining_fraction`). */
export function parseAntigravityUsage(stdout: string, now: number): AntigravityUsage | null {
  for (const line of stdout.split(/\r?\n/u)) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!record(event) || event.event !== "command_result" || !record(event.command)) continue;
    const command = event.command;
    if (command.name !== "usage" || !record(command.data) || !Array.isArray(command.data.groups))
      continue;
    const windows: AntigravityUsageWindow[] = [];
    for (const group of command.data.groups) {
      if (!record(group) || !Array.isArray(group.buckets)) continue;
      const groupName = typeof group.name === "string" ? group.name.trim().slice(0, 60) : "";
      for (const bucket of group.buckets) {
        if (!record(bucket)) continue;
        const remaining = bucket.remaining_fraction;
        if (typeof remaining !== "number" || !Number.isFinite(remaining)) continue;
        const window = typeof bucket.window === "string" ? bucket.window.trim().toLowerCase() : "";
        const kind = window === "5h" ? "primary" : window === "weekly" ? "secondary" : "other";
        const name = kind === "primary" ? "5 小时额度" : kind === "secondary" ? "每周额度" : "额度";
        const used = (1 - Math.min(1, Math.max(0, remaining))) * 100;
        const reset = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
        windows.push({
          kind,
          label: groupName ? `${groupName} · ${name}` : name,
          usedPercent: Math.round(used * 100) / 100,
          ...(Number.isFinite(reset) ? { resetsAt: Math.floor(reset / 1000) } : {}),
          ...(kind === "primary" ? { windowSeconds: 5 * 3600 } : {}),
          ...(kind === "secondary" ? { windowSeconds: 7 * 86400 } : {}),
        });
      }
    }
    if (windows.length) return { windows, fetchedAt: Math.floor(now / 1000) };
  }
  return null;
}

function defaultRunner(platform: NodeJS.Platform, cwd: string): AntigravityUsageRunner {
  return (environment) =>
    new Promise((resolve) => {
      const windows = platform === "win32";
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const child = spawn(windows ? '"agy"' : "agy", [...ARGS], {
        cwd,
        env: environment,
        shell: windows,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const timer = setTimeout(() => {
        timedOut = true;
        if (windows && child.pid !== undefined)
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
          }).on("error", () => child.kill());
        else child.kill();
      }, TIMEOUT_MS);
      child.stdout.on("data", (chunk: Buffer) => {
        stdout = (stdout + chunk.toString()).slice(-256 * 1024);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-16 * 1024);
      });
      child.once("error", () => {
        clearTimeout(timer);
        resolve({ code: null, stdout, stderr, timedOut });
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut });
      });
    });
}

export class AntigravityUsageReader {
  readonly #environment: () => Promise<NodeJS.ProcessEnv>;
  readonly #platform: NodeJS.Platform;
  readonly #run: AntigravityUsageRunner;
  readonly #fileExists: ((file: string) => boolean) | undefined;
  readonly #now: () => number;
  readonly #snapshotPath: string | undefined;
  readonly #home: string | undefined;
  #loaded: Promise<void> | null = null;
  #last: Omit<AntigravityUsageStatus, "installed"> = {};
  #inFlight: Promise<AntigravityUsageStatus> | null = null;

  constructor(options: {
    environment: () => Promise<NodeJS.ProcessEnv>;
    platform?: NodeJS.Platform;
    run?: AntigravityUsageRunner;
    fileExists?: (file: string) => boolean;
    now?: () => number;
    snapshotPath?: string;
    /** agy's data folder (`antigravityCliHome`); without it the login kind is not read. */
    antigravityHome?: string;
  }) {
    this.#environment = options.environment;
    this.#platform = options.platform ?? process.platform;
    this.#run = options.run ?? defaultRunner(this.#platform, os.tmpdir());
    this.#fileExists = options.fileExists;
    this.#now = options.now ?? Date.now;
    this.#snapshotPath = options.snapshotPath;
    this.#home = options.antigravityHome;
  }

  async #login(): Promise<AntigravityLogin | undefined> {
    return this.#home ? readAntigravityLogin(this.#home) : undefined;
  }

  /**
   * The status as shown: a pay-as-you-go project has no quota, so an old account's numbers or a
   * failed `/usage` from before the switch say nothing about it.
   */
  #shown(login: AntigravityLogin | undefined): Omit<AntigravityUsageStatus, "installed"> {
    if (login?.method === "gcp") {
      const rest = { ...this.#last };
      delete rest.usage;
      delete rest.error;
      return { ...rest, login };
    }
    return {
      ...this.#last,
      ...(this.#last.usage ? { observationOnly: true } : {}),
      ...(login ? { login } : {}),
    };
  }

  async #installed(): Promise<{ installed: boolean; environment: NodeJS.ProcessEnv }> {
    const environment = await this.#environment();
    return {
      installed: commandExists("agy", environment, this.#platform, this.#fileExists),
      environment,
    };
  }

  /** What is known without running agy: installed, and the last read (if any). */
  async status(): Promise<AntigravityUsageStatus> {
    const [{ installed }, login] = await Promise.all([
      this.#installed(),
      this.#login(),
      this.#loadSnapshot(),
    ]);
    return { installed, ...this.#shown(login) };
  }

  /** Disk/memory only: does not even wait for PATH discovery or launch agy. */
  async cached(): Promise<Omit<AntigravityUsageStatus, "installed">> {
    await this.#loadSnapshot();
    return this.#shown(await this.#login());
  }

  #loadSnapshot(): Promise<void> {
    this.#loaded ??= (async () => {
      if (!this.#snapshotPath) return;
      try {
        const text = await fs.readFile(this.#snapshotPath, "utf8");
        if (text.length > 128 * 1024) return;
        const parsed = cachedStatusSchema.safeParse(JSON.parse(text));
        if (parsed.success) {
          const { checkedAt } = parsed.data;
          // Once every window has reset, the saved numbers say nothing about today's quota (and
          // the login may have changed since): show none rather than a month-old reading.
          const now = Math.floor(this.#now() / 1000);
          const usage =
            parsed.data.usage &&
            parsed.data.usage.windows.every(
              (window) => window.resetsAt !== undefined && window.resetsAt <= now,
            )
              ? undefined
              : parsed.data.usage;
          this.#last = {
            ...(usage
              ? {
                  usage: {
                    fetchedAt: usage.fetchedAt,
                    windows: usage.windows.map((window) => ({
                      kind: window.kind,
                      label: window.label,
                      usedPercent: window.usedPercent,
                      ...(window.resetsAt !== undefined ? { resetsAt: window.resetsAt } : {}),
                      ...(window.windowSeconds !== undefined
                        ? { windowSeconds: window.windowSeconds }
                        : {}),
                    })),
                  },
                }
              : {}),
            ...(checkedAt !== undefined ? { checkedAt } : {}),
          };
        }
      } catch {
        /* Missing or invalid cache has no quota to display. */
      }
    })();
    return this.#loaded;
  }

  async #saveSnapshot(): Promise<void> {
    if (!this.#snapshotPath) return;
    try {
      await writePrivateQuotaCache(this.#snapshotPath, {
        usage: this.#last.usage,
        checkedAt: this.#last.checkedAt,
      });
      delete this.#last.cacheError;
    } catch {
      this.#last.cacheError = "USAGE_CACHE_SAVE_FAILED";
    }
  }

  /** Runs `/usage` now (one read at a time); the last numbers stay when it fails. */
  refresh(): Promise<AntigravityUsageStatus> {
    this.#inFlight ??= this.#read().finally(() => {
      this.#inFlight = null;
    });
    return this.#inFlight;
  }

  async #read(): Promise<AntigravityUsageStatus> {
    await this.#loadSnapshot();
    const { installed, environment } = await this.#installed();
    if (!installed) return { installed: false };
    const login = await this.#login();
    if (login?.method === "gcp") {
      // Pay-as-you-go has no quota to read: do not run `/usage`, and drop the old account's
      // numbers so they never come back as this login's.
      this.#last = { checkedAt: Math.floor(this.#now() / 1000) };
      await this.#saveSnapshot();
      return { installed: true, ...this.#shown(login) };
    }
    const result = await this.#run(environment).catch(() => null);
    const now = this.#now();
    const usage = result ? parseAntigravityUsage(result.stdout, now) : null;
    if (usage) this.#last = { usage, checkedAt: Math.floor(now / 1000) };
    else {
      const output = result ? `${result.stdout}\n${result.stderr}` : "";
      const error = !result
        ? "ANTIGRAVITY_START_FAILED"
        : result.timedOut
          ? "TIMEOUT"
          : /sign[ -]?in|authenticat|credential|log ?in|unauthori[sz]ed/iu.test(output)
            ? "ANTIGRAVITY_NOT_LOGGED_IN"
            : "USAGE_BAD_RESPONSE";
      this.#last = { ...this.#last, error, checkedAt: Math.floor(now / 1000) };
      // A failed read must not keep showing someone's quota as current.
      if (error === "ANTIGRAVITY_NOT_LOGGED_IN") delete this.#last.usage;
    }
    await this.#saveSnapshot();
    return {
      installed: true,
      ...this.#last,
      ...(!usage && this.#last.usage ? { observationOnly: true } : {}),
      ...(login ? { login } : {}),
    };
  }
}
