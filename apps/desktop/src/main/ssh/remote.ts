import path from "node:path";
import type { RemoteHost } from "../../shared/ssh";
import { hostById } from "./hosts";
import { run } from "./connection";

/**
 * Which host a working folder lives on. A remote session's `cwd` (its thread.worktreePath) is a path on that host; every file,
 * git, command and terminal operation that takes `cwd` asks here whether it's remote, and runs over SSH when it is. This one
 * gate makes Void's own tools (the agent's bash, git, files, terminal) run on the host, the same place the agent itself runs.
 */

const hosts = new Map<string, { dir: string; host: RemoteHost }>();

/** The host `cwd` lives on, or null if it's this computer's. */
export const remoteFor = (cwd: string | null): { dir: string; host: RemoteHost } | null => (cwd ? (hosts.get(cwd) ?? null) : null);

/** Notes (or forgets) a thread's remote host and its working folder, so its reply's tools all run there. */
export async function noteThread(dir: string, thread: { hostId?: string; worktreePath?: string | null }): Promise<void> {
  if (!thread.worktreePath) return;
  const host = thread.hostId ? await hostById(dir, thread.hostId) : null;
  if (host) hosts.set(thread.worktreePath, { dir, host });
  else hosts.delete(thread.worktreePath);
}

/** A path, quoted for a remote shell (each `'` out again, so it can't run its own words). */
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Files in a working folder, local or remote, with the calls files.ts needs: read, write, make a folder, list one, and tell
 * whether a path is a folder. When `cwd` is remote, each runs on its host over ssh; a binary file travels as base64. The file
 * layer has no other entry point: files.ts reads and writes only through here.
 */
export const remoteFs = {
  /** A file's whole text (utf8) from `cwd`. */
  readText: async (cwd: string, file: string): Promise<string> => {
    const remote = remoteFor(cwd);
    if (remote) return (await run(remote.dir, remote.host, `cat ${sh(file)}`, { timeout: 30_000 })).stdout;
    const { readFile } = await import("node:fs/promises");
    return readFile(file, "utf8");
  },
  /** A file's bytes (an image or PDF), or null if it isn't a file. */
  readBytes: async (cwd: string, file: string): Promise<Buffer | null> => {
    const remote = remoteFor(cwd);
    if (remote) {
      const { stdout } = await run(remote.dir, remote.host, `base64 -w0 ${sh(file)} 2>/dev/null`, { timeout: 30_000 }).catch(() => ({ stdout: "" }));
      return stdout ? Buffer.from(stdout, "base64") : null;
    }
    const { readFile, stat } = await import("node:fs/promises");
    const s = await stat(file).catch(() => null);
    return s?.isFile() ? readFile(file) : null;
  },
  /** Writes `text` to `file` (making its folders). */
  writeText: async (cwd: string, file: string, text: string): Promise<void> => {
    const remote = remoteFor(cwd);
    if (remote) {
      const b64 = Buffer.from(text, "utf8").toString("base64");
      await run(remote.dir, remote.host, `mkdir -p ${sh(path.dirname(file))} && printf '%s' ${sh(b64)} | base64 -d > ${sh(file)}`, { timeout: 30_000 });
      return;
    }
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  },
  /** Whether `file` is a folder. */
  isDir: async (cwd: string, file: string): Promise<boolean> => {
    const remote = remoteFor(cwd);
    if (remote) return (await run(remote.dir, remote.host, `test -d ${sh(file)} && echo yes || echo no`, { timeout: 10_000 }).catch(() => ({ stdout: "no" }))).stdout.trim() === "yes";
    const { stat } = await import("node:fs/promises");
    return (await stat(file).catch(() => null))?.isDirectory() ?? false;
  },
  /** A folder's names, its hidden files out. */
  listFolder: async (cwd: string, folder: string): Promise<{ name: string; directory: boolean }[]> => {
    const remote = remoteFor(cwd);
    if (remote) {
      const { stdout } = await run(remote.dir, remote.host, `ls -Ap ${sh(folder)} 2>/dev/null`, { timeout: 10_000 }).catch(() => ({ stdout: "" }));
      return stdout.split("\n").map((n) => n.trim()).filter((n) => n && !n.startsWith(".")).map((n) => ({ name: n.replace(/\/$/, ""), directory: n.endsWith("/") }));
    }
    const { readdir, stat } = await import("node:fs/promises");
    const names = (await readdir(folder)).filter((n) => !n.startsWith(".") && n !== "node_modules").sort((a, b) => a.localeCompare(b));
    const out: { name: string; directory: boolean }[] = [];
    for (const name of names) out.push({ name, directory: (await stat(path.join(folder, name)).catch(() => null))?.isDirectory() ?? false });
    return out;
  },
};
