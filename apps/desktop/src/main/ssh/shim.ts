import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { app } from "electron";
import type { RemoteHost } from "../../shared/ssh";
import type { Found } from "../cli-agents/types";

/**
 * The shim that stands in for a coding agent's own program when a turn runs on a remote host (src/remote/shim.mjs): the app's
 * code (claude-code.ts, codex.ts) keeps spawning a local program and speaking its protocol, only the program is this shim, which
 * forwards stdio over ssh to the real agent on the host. The shim is written once per host into the data folder, found.path
 * points at it; the agent's command on the host and the remote worktree go in the turn's env (VOID_SSH_*), which the shim reads.
 */

export const SSH_DIR = "VOID_SSH_DIR";
export const SSH_HOST = "VOID_SSH_HOST";
export const SSH_CWD = "VOID_SSH_CWD";
export const SSH_AGENT = "VOID_SSH_AGENT";

/** The shim's source (packaged, or the source tree from source). */
function shimSource(): string {
  return app.isPackaged ? path.join(process.resourcesPath, "runner", "shim.mjs") : path.join(__dirname, "..", "..", "..", "src", "remote", "shim.mjs");
}

/** The local path the app runs in place of the agent, per host: a file the SDK / RpcProcess can exec directly. */
export function shimPath(dir: string, host: RemoteHost): string {
  const folder = path.join(dir, "ssh", host.id, "bin");
  return process.platform === "win32" ? path.join(folder, "agent.cmd") : path.join(folder, "agent");
}

/** Writes the shim (and its Windows wrapper), once: a wrapper that runs the shim's Node program with the app's own runtime. */
export function ensureShim(dir: string, host: RemoteHost): void {
  const folder = path.join(dir, "ssh", host.id, "bin");
  mkdirSync(folder, { recursive: true });
  if (process.platform === "win32") {
    writeFileSync(path.join(folder, "agent.cmd"), `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" "${shimSource()}" %*\r\n`);
  } else {
    writeFileSync(path.join(folder, "agent"), `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec "${process.execPath}" "${shimSource()}" "$@"\n`);
    chmodSync(path.join(folder, "agent"), 0o755);
  }
}

/** The `Found` a remote turn runs with: the shim in place of the agent's binary. */
export function remoteFound(dir: string, host: RemoteHost, found: Found): Found {
  ensureShim(dir, host);
  return { ...found, path: shimPath(dir, host), how: `${found.how} (on ${host.name})` };
}

/**
 * The env a remote turn runs with: the shim's own instructions, and the app's other variables kept. `remoteCwd` is the
 * worktree's path on the host. The agent's name on the host (`agentCommand`) becomes VOID_SSH_AGENT for the shim.
 */
export function remoteEnv({ dir, host, remoteCwd, agentCommand, env }: { dir: string; host: RemoteHost; remoteCwd: string; agentCommand: string; env: Record<string, string> }): Record<string, string> {
  return {
    ...env,
    [SSH_DIR]: dir,
    [SSH_HOST]: host.id,
    [SSH_CWD]: remoteCwd,
    [SSH_AGENT]: agentCommand,
  };
}

/** The agent's command on the host, by the agent's id ("claude-code" → "claude", "codex" → "codex"). */
export const agentCommandFor = (id: string): string => (id === "claude-code" ? "claude" : id);
