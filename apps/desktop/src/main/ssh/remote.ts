import type { RemoteHost } from "../../shared/ssh";
import { exec } from "../children";
import { hostById } from "./hosts";
import { run } from "./connection";

/**
 * Which host a working folder lives on. A remote session's `cwd` (its thread.worktreePath) is a path on a host; every file, git
 * and command operation that takes that `cwd` asks here whether it's remote, and runs over SSH when it is. This is the single
 * gate that makes Void's own tools (bash, git, files, terminal) run on the host, the same place the agent's run.
 */

const hosts = new Map<string, { dir: string; host: RemoteHost }>();

/** Note that `cwd` is a path on `host` (a remote session's working folder). */
export const noteRemote = (dir: string, host: RemoteHost, cwd: string) => {
  hosts.set(cwd, { dir, host });
};

/** The host `cwd` lives on, or null if it's this computer's. */
export const remoteFor = (cwd: string | null): { dir: string; host: RemoteHost } | null => (cwd ? (hosts.get(cwd) ?? null) : null);

export const forgetRemote = (cwd: string) => {
  hosts.delete(cwd);
};

/** A host's working folder registered again (its host re-read from disk), so a restarted app knows its hosts' folders. */
export async function remapRemote(dir: string, cwd: string, hostId: string): Promise<void> {
  const host = await hostById(dir, hostId);
  if (host) hosts.set(cwd, { dir, host });
}

/** Notes (or forgets) a thread's remote host and its working folder, so its reply's tools run there. */
export async function noteThread(dir: string, thread: { hostId?: string; worktreePath?: string | null }): Promise<void> {
  if (!thread.worktreePath) return;
  const host = thread.hostId ? await hostById(dir, thread.hostId) : null;
  if (host) hosts.set(thread.worktreePath, { dir, host });
  else hosts.delete(thread.worktreePath);
}

/** Runs `command` in `cwd`: on the host over SSH if `cwd` is remote, else this computer's shell (as tasks.ts does). */
export function remoteRun(cwd: string, command: string, options: { timeout?: number } = {}): Promise<{ stdout: string; stderr: string }> {
  const remote = remoteFor(cwd);
  if (!remote) return exec(command, [], { shell: true, ...options });
  return run(remote.dir, remote.host, command, options);
}
