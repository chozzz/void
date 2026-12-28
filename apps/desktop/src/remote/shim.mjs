#!/usr/bin/env node
/**
 * Void's agent shim: the app runs this single executable in place of a coding agent's binary (claude, codex, …) when a session's
 * host is remote. It forwards its own stdin/stdout/stderr and exit code over ssh, re-running the real agent on the host in the
 * remote worktree. Its environment carries what it needs (main/ssh/shim.ts sets them):
 *
 *   VOID_SSH_DIR   - the app's data folder (where ssh-hosts.json lives)
 *   VOID_SSH_HOST  - the host's id
 *   VOID_SSH_CWD   - the remote working folder to run the agent in
 *   VOID_SSH_AGENT - the agent's command on the host (e.g. "claude" or "codex")
 *
 * Arguments are forwarded verbatim (each single-quote-escaped onto the remote command line), and stdin is carried over ssh, so
 * the SDK / RPC process the app already runs locally keeps working unchanged, just with the agent's own program remote.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";

const dir = process.env.VOID_SSH_DIR;
const hostId = process.env.VOID_SSH_HOST;
const remoteCwd = process.env.VOID_SSH_CWD || "~";
const agent = process.env.VOID_SSH_AGENT || "claude";
const args = process.argv.slice(2);

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

if (!dir || !hostId) fail("Void's ssh shim ran without VOID_SSH_DIR/VOID_SSH_HOST.");

let host;
try {
  const raw = JSON.parse(readFileSync(path.join(dir, "ssh-hosts.json"), "utf8"));
  host = (Array.isArray(raw) ? raw : []).find((h) => h && h.id === hostId);
} catch (e) {
  fail(`Couldn't read ssh-hosts.json: ${e.message}`);
}
if (!host) fail(`No host named ${hostId}.`);

const home = os.homedir();
const resolvePath = (file) => (file === "~" ? home : file.startsWith("~/") || file.startsWith("~\\") ? path.join(home, file.slice(2)) : file);
const target = `${host.user ? `${host.user}@` : ""}${host.host}`;
const sshArgs = [
  "-o", "BatchMode=yes",
  "-o", "ConnectTimeout=10",
  "-p", String(host.port || 22),
  ...(host.keyPath ? ["-i", resolvePath(host.keyPath)] : []),
];

// Each argument, single-quote-escaped, onto the remote command line.
const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const command = `cd ${quote(remoteCwd)} && exec ${quote(agent)} ${args.map(quote).join(" ")}`;

const child = spawn("ssh", [...sshArgs, target, command], { stdio: ["inherit", "inherit", "inherit"], windowsHide: true });

process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.on("close", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  }
  process.exit(code ?? 1);
});
child.on("error", (err) => fail(err.message));
