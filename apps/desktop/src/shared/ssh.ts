/**
 * Remote hosts the app's agents can run a session on, over SSH: how a host is reached, and how it last answered. The app keeps
 * the list in ssh-hosts.json (main/ssh/hosts.ts), each with its fingerprint (accepted once, then checked), the key to sign in
 * with, and the runner program's version it has (main/ssh/runner.ts copies a newer one as it's needed).
 */

/** One host the user has added: enough to `ssh` to it, nothing secret beyond a key path on this computer. */
export interface RemoteHost {
  /** The app's ID; the host's own fields can change (a new IP, a new key). */
  id: string;
  /** Shown where the host is picked (a session's, a project's): what the user called it. */
  name: string;
  /** `user@host` or `host`; no port (kept apart, so a changed port isn't a changed name). */
  host: string;
  /** The user on the host; "" for the SSH config's. */
  user: string;
  /** The TCP port; 22, unless it's another. */
  port: number;
  /** The private key's path on this computer; "" for an agent's, or `~/.ssh`'s. */
  keyPath: string;
  /** The host key's fingerprint (SHA256), once known: changed, the connection is refused till it's accepted again. */
  fingerprint: string;
  /** Whether `ssh` to it last worked, and its hostname. */
  reachable: boolean;
  /** When it last answered (or was refused). */
  lastSeen: number;
  /** A folder on the host to browse from when picking a session's working folder (~, if none). */
  mirrorRoot: string;
}

/** A folder on a host, as listed to pick a session's remote working folder. */
export interface RemoteFolder {
  /** Its path on the host (absolute). */
  path: string;
  /** Its name (the last part); "/" for a root. */
  name: string;
  /** Whether it's a folder (else a file). */
  folder: boolean;
}

/** A host as the page picks it: never its key path or fingerprint, which stay in the main process. */
export interface RemoteHostSummary {
  id: string;
  name: string;
  /** `user@host:port`. */
  address: string;
  reachable: boolean;
  lastSeen: number;
}

/** What adding or editing a host asks for, all but its secrets. A password is kept encrypted, never on the host's row. */
export interface RemoteHostInput {
  name: string;
  host: string;
  user: string;
  port: number;
  keyPath: string;
  mirrorRoot: string;
  /** For a host signed in by password, not a key; left empty, its SSH key is used. */
  password?: string;
}

/** The state of one session's remote side, as the page shows it: not set up, being set up, working, or gone. */
export type RemoteState = "none" | "connecting" | "working" | "error";
