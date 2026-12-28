import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RemoteHost } from "../../shared/ssh";
import { adopt, release, signal, exec, ExecError } from "../children";

/**
 * SSH to a remote host, as the system's `ssh` does it (whatever the OS: OpenSSH on macOS, Linux and Windows). No ControlMaster
 * (Windows' OpenSSH can't reliably multiplex it: its socket fails "getsockname: Not a socket"), so each command is its own
 * connection; the app's tools reach the host over a dedicated `ssh -N -R` tunnel, one per turn. Host keys are kept per host
 * (TOFU); a command past its time is ended; nothing here can hang the window asking for a password (BatchMode, or a password
 * given on a TTY once).
 */

/** Where a host's known_hosts lives (space-free, so Windows' ssh never splits the -o value on the app data folder's space). */
export const hostDir = (dir: string, id: string) => {
  const key = createHash("sha256").update(`${dir}\0${id}`).digest("hex").slice(0, 16);
  return path.join(os.tmpdir(), "void-ssh", key).split(path.sep).join("/");
};

/** Makes the folder a host's known_hosts lives in (ssh won't make it itself, and won't connect without it). */
function ensureDir(dir: string, id: string): void {
  mkdirSync(hostDir(dir, id), { recursive: true });
}

const knownHosts = (dir: string, id: string) => path.join(hostDir(dir, id), "known_hosts");

/** `user@host` as ssh takes it; the port and key are given as flags, never in the name. */
export const target = (host: RemoteHost) => `${host.user ? `${host.user}@` : ""}${host.host}`;

/** A path the user typed with `~` (a key's path), as its real path on this computer. */
function homeOf(file: string): string {
  if (file === "~") return os.homedir();
  if (file.startsWith("~/") || file.startsWith("~\\")) return path.join(os.homedir(), file.slice(2));
  return file;
}

/** A host's key, as its path resolves (its `~` out to the home folder). */
const keyOf = (host: RemoteHost) => (host.keyPath ? ["-i", homeOf(host.keyPath)] : []);

/** A full `ssh` command's argv for a host (its options, then its target), for a PTY (the terminal) to run as-is. */
export const sshArgs = (dir: string, host: RemoteHost): [string, string[]] => ["ssh", [...baseArgs(dir, host), target(host)]];

/** The options every ssh to `host` is run with: its own known_hosts, no password, no asks. */
export function baseArgs(dir: string, host: RemoteHost): string[] {
  return [
    "-o", `UserKnownHostsFile=${knownHosts(dir, host.id)}`,
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=10",
    "-p", String(host.port),
    ...keyOf(host),
  ];
}

/** Answers ssh's own prompt once (for a password host), in a TTY, and returns once the connection's made. */
async function withPassword(dir: string, host: RemoteHost, command: string[], password: string): Promise<void> {
  const { spawn: spawnPty } = await import("node-pty");
  const args = [...baseArgs(dir, host), target(host), ...command];
  await new Promise<void>((resolve, reject) => {
    const pty = spawnPty("ssh", args, { name: "xterm-256color", cols: 80, rows: 8, env: process.env });
    let said = "";
    let sent = false;
    const timer = setTimeout(() => { try { pty.kill(); } catch { /* gone */ } reject(new Error("The host took too long to answer.")); }, 15_000);
    pty.onData((data: string) => {
      said = (said + data).slice(-2000);
      if (!sent && /[Pp]assword:/.test(said)) {
        sent = true;
        pty.write(`${password}\r`);
      }
    });
    pty.onExit(({ exitCode }: { exitCode: number }) => {
      clearTimeout(timer);
      if (exitCode === 0) resolve();
      else reject(new Error(said.trim().split("\n").at(-1)?.trim() || "Couldn't connect (wrong password?)"));
    });
  });
}

/** Why ssh couldn't connect, in its own words (its stderr), not the shell-out's. */
function sshError(err: unknown): Error {
  const said = err instanceof ExecError ? err.stderr.trim() : "";
  return new Error(said.split("\n").find((line) => line.trim() && !line.startsWith("hint:"))?.trim() || (err instanceof Error ? err.message : String(err)));
}

/** Runs one ssh command on the host; its stdout/stderr and exit. `password` answers a password prompt when there's no key. */
async function sshOnce(dir: string, host: RemoteHost, command: string[], options: { password?: string | null; timeout?: number } = {}): Promise<{ stdout: string; stderr: string }> {
  ensureDir(dir, host.id);
  const { password = null, timeout = 0 } = options;
  try {
    return await exec("ssh", [...baseArgs(dir, host), target(host), ...command], { timeout, maxBuffer: 256 * 1024 * 1024 });
  } catch (err) {
    if (!password) throw sshError(err);
    await withPassword(dir, host, command, password);
    return { stdout: "", stderr: "" };
  }
}

/** Brings the connection up (its host key accepted if new); tests that `ssh` reaches the host. */
export async function connect(dir: string, host: RemoteHost, password: string | null = null): Promise<void> {
  await sshOnce(dir, host, ["true"], { password, timeout: 15_000 });
}

/** A command run on the host, once; its stdout/stderr as text, past its `timeout` asked to end (it fails then). */
export function run(dir: string, host: RemoteHost, command: string, options: { timeout?: number; password?: string | null } = {}): Promise<{ stdout: string; stderr: string }> {
  const { timeout = 0, password = null } = options;
  return exec("ssh", [...baseArgs(dir, host), target(host), command], { timeout, maxBuffer: 256 * 1024 * 1024 }).then(
    (done) => done,
    (err: unknown) => (password ? withPassword(dir, host, [command], password).then(() => ({ stdout: "", stderr: "" })) : Promise.reject(sshError(err))),
  );
}

/** A program started on the host and kept running (the runner): its stdio carried over ssh, stopped with the app (children.ts). */
export function spawnSsh(dir: string, host: RemoteHost, command: string): ChildProcess {
  ensureDir(dir, host.id);
  const child = spawn("ssh", [...baseArgs(dir, host), target(host), command], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  adopt(child.pid, true);
  child.once("exit", () => release(child.pid));
  child.once("error", () => release(child.pid));
  return child;
}

/** Ends a running child, whatever OS does it (children.ts's signal): the ssh side stops its remote too. */
export const stop = (child: ChildProcess) => signal(child.pid, true, "SIGTERM");

/** A host's known_hosts file, read for its fingerprint after a first accept-new connect; "" if it's not there. */
export async function readFingerprint(dir: string, id: string): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  try {
    const text = await readFile(knownHosts(dir, id), "utf8");
    const line = text.split("\n").find((l) => l && !l.startsWith("#") && !l.startsWith("@"));
    return line ? (line.split(/\s+/).at(-1)?.trim() ?? "") : "";
  } catch {
    return "";
  }
}

/** A random token for a reverse-forwarded port's remote binder, one per connection. */
export const randomId = () => randomBytes(6).toString("hex");

/** A live `ssh -N -R` tunnel: the host's `remotePort` reaches this computer's `localPort`. Stop it with `stop`. */
export function forward(dir: string, host: RemoteHost, localPort: number, remotePort: number): ChildProcess {
  ensureDir(dir, host.id);
  const child = spawn("ssh", [...baseArgs(dir, host), "-N", "-R", `${remotePort}:127.0.0.1:${localPort}`, target(host)], { stdio: "ignore", windowsHide: true });
  adopt(child.pid, true);
  child.once("error", () => release(child.pid));
  return child;
}

/** Takes a forward back off (its process ended; its port released). */
export const cancelForward = (child: ChildProcess) => stop(child);
