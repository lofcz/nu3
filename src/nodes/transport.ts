import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { NodeConfig } from "../types.ts";

export interface RunCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export function shellQuote(input: string): string {
  return `'${input.replace(/'/g, "'\\''")}'`;
}

export function cleanSshStderr(raw: string): string {
  return raw
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/post-quantum key exchange|store now, decrypt later|openssh\.com\/pq|server may need to be upgraded/i.test(
          line,
        ),
    )
    .join("\n")
    .trim();
}

export function buildSshArgs(
  node: NodeConfig,
  connectTimeoutSec = 10,
  multiplex = true,
): string[] {
  const args = [
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${connectTimeoutSec}`,
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=8",
  ];
  if (multiplex) {
    const sshDir = join(homedir(), ".ssh");
    try {
      mkdirSync(sshDir, { recursive: true });
    } catch {
      // Ignore if read-only
    }
    args.push(
      "-o",
      "ControlMaster=auto",
      "-o",
      "ControlPersist=180",
      "-o",
      `ControlPath=${join(sshDir, "cm-nu3-%r@%h:%p")}`,
    );
  } else {
    args.push("-o", "ControlMaster=no");
  }
  if (node.sshPort) {
    args.push("-p", String(node.sshPort));
  }
  return args;
}

export function buildRsyncSshCmd(node: NodeConfig, connectTimeoutSec = 15): string {
  return `ssh ${buildSshArgs(node, connectTimeoutSec).map(shellQuote).join(" ")}`;
}

export function spawnCapture(
  bin: string,
  args: string[],
  opts: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    input?: string;
    timeoutMs?: number;
    detached?: boolean;
  } = {},
): Promise<RunCommandResult> {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: Boolean(opts.detached),
      stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const killChild = (sig: NodeJS.Signals) => {
      if (opts.detached && child.pid) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fall through
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Already dead
      }
    };

    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killChild("SIGTERM");
        setTimeout(() => killChild("SIGKILL"), 4000).unref?.();
      }, opts.timeoutMs);
      timer.unref?.();
    }

    child.stdout?.on("data", (d: Buffer) => outChunks.push(d));
    child.stderr?.on("data", (d: Buffer) => errChunks.push(d));
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolvePromise({
        status: 1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: err.message,
        timedOut,
        durationMs: Date.now() - started,
      });
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolvePromise({
        status: timedOut ? 124 : code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        timedOut,
        durationMs: Date.now() - started,
      });
    });

    if (opts.input !== undefined && child.stdin) {
      child.stdin.write(opts.input);
      child.stdin.end();
    }
  });
}

function buildPathPrefix(extraPath?: string[]): string {
  const defaultExtra = [
    "$HOME/.local/bin",
    "$HOME/.bun/bin",
    "/opt/agy",
    "/usr/local/bin",
  ];
  const merged = [...new Set([...(extraPath ?? []), ...defaultExtra])];
  return `export PATH="${merged.join(":")}:$PATH"; `;
}

/**
 * Runs a shell command on a node according to its protocol (`local`, `ssh`, `ssh+docker`).
 * Set `hostOnly: true` to run on the SSH host instead of inside the docker container
 * (needed for docker inspect/start or host-side auth/rsync paths).
 */
export async function runOnNode(
  node: NodeConfig,
  shellCommand: string,
  opts: {
    hostOnly?: boolean;
    env?: Record<string, string>;
    cwd?: string;
    input?: string;
    timeoutMs?: number;
    connectTimeoutSec?: number;
  } = {},
): Promise<RunCommandResult> {
  const mergedEnv = { ...(node.env ?? {}), ...(opts.env ?? {}) };
  const fullShell = `${buildPathPrefix(node.extraPath)}${opts.cwd ? `cd ${shellQuote(opts.cwd)} && ` : ""}${shellCommand}`;

  if (node.protocol === "local") {
    return await spawnCapture("bash", ["-c", fullShell], {
      env: { ...process.env, ...mergedEnv },
      input: opts.input,
      timeoutMs: opts.timeoutMs,
      detached: true,
    });
  }

  const sshHost = node.sshHost ?? node.id;
  // Disable ControlMaster multiplexing on long-running commands (>30s) so high-concurrency
  // worker pools never hit OpenSSH's default MaxSessions=10 limit on a single socket.
  const useMux = (opts.timeoutMs ?? 0) > 0 && (opts.timeoutMs ?? 0) <= 30_000;
  const sshArgs = buildSshArgs(node, opts.connectTimeoutSec ?? 10, useMux);

  if (node.protocol === "ssh" || opts.hostOnly) {
    const envPrefix = Object.entries(mergedEnv)
      .map(([k, v]) => `${k}=${shellQuote(v)}`)
      .join(" ");
    const remoteCmd = envPrefix ? `${envPrefix} bash -c ${shellQuote(fullShell)}` : `bash -c ${shellQuote(fullShell)}`;
    const res = await spawnCapture("ssh", [...sshArgs, sshHost, remoteCmd], {
      input: opts.input,
      timeoutMs: opts.timeoutMs,
    });
    return { ...res, stderr: cleanSshStderr(res.stderr) };
  }

  // ssh+docker
  if (!node.container) {
    throw new Error(`Node "${node.id}" uses protocol "ssh+docker" but has no "container" configured.`);
  }
  const dockerParts: string[] = ["docker", "exec"];
  if (opts.input !== undefined) dockerParts.push("-i");
  for (const [k, v] of Object.entries(mergedEnv)) {
    dockerParts.push("-e", `${k}=${v}`);
  }
  dockerParts.push(node.container, "bash", "-c", fullShell);
  const remoteCmd = dockerParts.map(shellQuote).join(" ");
  const res = await spawnCapture("ssh", [...sshArgs, sshHost, remoteCmd], {
    input: opts.input,
    timeoutMs: opts.timeoutMs,
  });
  return { ...res, stderr: cleanSshStderr(res.stderr) };
}

export async function rsyncPush(
  node: NodeConfig,
  localSrc: string,
  remoteHostDest: string,
  opts: { delete?: boolean; excludes?: string[]; timeoutMs?: number } = {},
): Promise<RunCommandResult> {
  if (node.protocol === "local") {
    return { status: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 };
  }
  const sshHost = node.sshHost ?? node.id;
  const args = ["-az"];
  if (opts.delete) args.push("--delete");
  for (const ex of opts.excludes ?? []) {
    args.push(`--exclude=${ex}`);
  }
  args.push("-e", buildRsyncSshCmd(node), localSrc, `${sshHost}:${remoteHostDest}`);
  const res = await spawnCapture("rsync", args, { timeoutMs: opts.timeoutMs ?? 120_000 });
  return { ...res, stderr: cleanSshStderr(res.stderr) };
}

export async function rsyncPull(
  node: NodeConfig,
  remoteHostSrc: string,
  localDest: string,
  opts: { excludes?: string[]; update?: boolean; timeoutMs?: number } = {},
): Promise<RunCommandResult> {
  if (node.protocol === "local") {
    return { status: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 };
  }
  const sshHost = node.sshHost ?? node.id;
  const args = ["-az"];
  if (opts.update) args.push("--update");
  for (const ex of opts.excludes ?? []) {
    args.push(`--exclude=${ex}`);
  }
  args.push("-e", buildRsyncSshCmd(node), `${sshHost}:${remoteHostSrc}`, localDest);
  const res = await spawnCapture("rsync", args, { timeoutMs: opts.timeoutMs ?? 120_000 });
  return { ...res, stderr: cleanSshStderr(res.stderr) };
}

export async function killRemotePattern(node: NodeConfig, pattern: string): Promise<void> {
  if (!pattern.trim()) return;
  await runOnNode(node, `pkill -f ${shellQuote(pattern)} || true`, { timeoutMs: 10_000 }).catch(
    () => {},
  );
}
