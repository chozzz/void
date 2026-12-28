import { createInterface } from "node:readline";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { z } from "zod";
import { app } from "electron";
import type { RemoteHost } from "../../shared/ssh";
import { parseAs } from "../json";
import { baseArgs, spawnSsh, stop, run } from "./connection";

/**
 * The remote runner (src/remote/runner.mjs), copied onto a host and run there, spoken to in newline JSON-RPC (the shape of
 * cli-agents/rpc.ts). It starts the coding agent on the host and mirrors that host's side of a worktree. The runner program is
 * bundled in the app's resources (electron-builder.yml), copied once per host, then left there.
 */

const Incoming = z.object({
  id: z.union([z.number(), z.string()]).nullish(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});

const RUNNER_REMOTE = "~/.void/runner.mjs";

/** Where the runner program is, packed in the app (or the source tree, from source). */
function runnerSource(): string {
  if (app.isPackaged) return path.join(process.resourcesPath, "runner", "runner.mjs");
  return path.join(__dirname, "..", "..", "..", "src", "remote", "runner.mjs");
}

/** `user@host` as ssh takes it. */
const target = (host: RemoteHost) => `${host.user ? `${host.user}@` : ""}${host.host}`;

/** Copies the bundled runner to the host. */
export async function ensureRunner(dir: string, host: RemoteHost): Promise<void> {
  const { readFileSync } = await import("node:fs");
  const local = readFileSync(runnerSource(), "utf8");
  await run(dir, host, "mkdir -p ~/.void", { timeout: 10_000 }).catch(() => {});
  await new Promise<void>((resolve, reject) => {
    const child = spawn("ssh", [...baseArgs(dir, host), target(host), `cat > ${RUNNER_REMOTE}`], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    child.stdin.end(local);
    child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`Couldn't copy the runner (exit ${String(code)}).`))));
    child.once("error", reject);
    child.on("error", () => {});
  });
}

/** A Node on the host (its `node`), to run the runner with; null none. */
export async function runnerCommand(dir: string, host: RemoteHost): Promise<string | null> {
  const said = await run(dir, host, "command -v node || true", { timeout: 10_000 }).then((done) => done.stdout.trim(), () => "");
  return said || null;
}

/** One conversation with the runner: request/reply against src/remote/runner.mjs's methods. */
export class RemoteRunner {
  private readonly child: ChildProcess;
  private nextId = 1;
  private readonly pending = new Map<string, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
  readonly exited: Promise<void>;
  onNotification: (method: string, params: unknown) => void = () => {};

  constructor(dir: string, host: RemoteHost, command: string) {
    this.child = spawnSsh(dir, host, command);
    this.exited = new Promise((resolve) => {
      this.child.once("error", (err) => {
        this.fail(new Error(`The runner on ${host.name} couldn't start: ${err.message}`));
        resolve();
      });
      this.child.once("exit", (code) => {
        this.fail(new Error(`The runner on ${host.name} stopped (${String(code)}).`));
        resolve();
      });
    });
    this.child.stderr?.setEncoding("utf8");
    this.child.stderr?.on("data", () => {});
    if (this.child.stdout) {
      createInterface({ input: this.child.stdout }).on("line", (line) => this.receive(line));
    }
  }

  private fail(errorMessage: Error): void {
    for (const pending of this.pending.values()) pending.reject(errorMessage);
    this.pending.clear();
  }

  private send(message: Record<string, unknown>): void {
    if (this.child.stdin?.writable) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private receive(line: string): void {
    const message = parseAs(line, Incoming);
    if (!message) return;
    if (message.method !== undefined) return this.onNotification(message.method, message.params);
    if (typeof message.id !== "string" && typeof message.id !== "number") return;
    const waiting = this.pending.get(String(message.id));
    if (!waiting) return;
    this.pending.delete(String(message.id));
    if (message.error) waiting.reject(new Error(message.error.message));
    else waiting.resolve(message.result);
  }

  async request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = String(this.nextId++);
    const answer = new Promise<unknown>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.send({ jsonrpc: "2.0", id, method, params });
    return answer;
  }

  private async ask<T>(method: string, schema: z.ZodType<T>, params: Record<string, unknown> = {}): Promise<T> {
    return schema.parse(await this.request(method, params));
  }

  /** Starts a program (the agent) on the host, returning its run id; output comes as `out`/`err`/`exit` notifications. */
  start(command: string, cwd: string, env: Record<string, string>): Promise<string> {
    return this.ask("start", z.object({ id: z.string() }), { command, cwd, env }).then((r) => r.id);
  }

  exec(command: string, cwd: string, env: Record<string, string>, timeout = 0): Promise<{ code: number | string; stdout: string; stderr: string }> {
    return this.ask("exec", z.object({ code: z.union([z.number(), z.string()]), stdout: z.string(), stderr: z.string() }), { command, cwd, env, timeout });
  }

  stopChild(id: string): void {
    void this.request("stop", { id }).catch(() => {});
  }

  input(id: string, line: string): void {
    void this.request("input", { id, line }).catch(() => {});
  }

  readFile(cwd: string, file: string): Promise<string | null> {
    return this.ask("read", z.object({ data: z.string().nullable() }), { cwd, file }).then((r) => r.data);
  }

  async writeFile(cwd: string, file: string, data: string): Promise<void> {
    await this.request("write", { cwd, file, data });
  }

  async remove(cwd: string, file: string): Promise<void> {
    await this.request("rm", { cwd, file });
  }

  async close(): Promise<void> {
    stop(this.child);
    await this.exited.catch(() => {});
  }
}
