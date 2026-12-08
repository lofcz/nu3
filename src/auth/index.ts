import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { expandHome } from "../config.ts";
import {
  buildRsyncSshCmd,
  cleanSshStderr,
  runOnNode,
  shellQuote,
  spawnCapture,
} from "../nodes/transport.ts";
import { getAuthInspectPaths, inspectProviderAuthOnNode } from "../providers/observe.ts";
import {
  ALL_PROVIDERS,
  type NodeConfig,
  type Nu3Config,
  type ProviderAuthStatus,
  type ProviderId,
} from "../types.ts";

export interface AuthTransferOptions {
  provider: ProviderId;
  fromNode: string;
  toNode: string;
  /** Transfer a single named cx account (e.g. "work" -> cx-accounts/profile-work). */
  account?: string;
  /** Include extra config/account files defined in authPaths.extraPaths. */
  includeExtra?: boolean;
  /** Create timestamped backup on target before overwriting (default true). */
  backup?: boolean;
  dryRun?: boolean;
}

export interface AuthTransferItemResult {
  label: string;
  sourceSpec: string;
  destSpec: string;
  backedUpTo?: string;
  transferred: boolean;
  skippedReason?: string;
}

export interface AuthTransferResult {
  ok: boolean;
  provider: ProviderId;
  fromNode: string;
  toNode: string;
  dryRun: boolean;
  items: AuthTransferItemResult[];
  error?: string;
}

function getNodeOrThrow(config: Nu3Config, nodeId: string): NodeConfig {
  const node = config.nodes[nodeId];
  if (!node) {
    throw new Error(
      `Unknown node "${nodeId}". Configured nodes: ${Object.keys(config.nodes).join(", ")}`,
    );
  }
  return node;
}

function resolveAuthFileSet(
  node: NodeConfig,
  provider: ProviderId,
  opts: { account?: string; includeExtra?: boolean },
): Array<{ label: string; path: string; isDir?: boolean }> {
  const paths = getAuthInspectPaths(node, provider);
  const expand = (p: string) => (node.protocol === "local" ? expandHome(p) : p);

  if (opts.account && provider === "cx") {
    const accBase =
      paths.find((p) => p.endsWith("cx-accounts")) ??
      join(dirname(paths[0]), "cx-accounts");
    const profileName = opts.account.startsWith("profile-")
      ? opts.account
      : `profile-${opts.account}`;
    return [
      {
        label: `cx-account:${opts.account}`,
        path: join(expand(accBase), profileName),
        isDir: true,
      },
    ];
  }

  const primary = { label: basename(paths[0]), path: expand(paths[0]) };
  if (!opts.includeExtra) {
    return [primary];
  }
  return paths.map((p) => ({
    label: basename(p),
    path: expand(p),
    isDir: p.endsWith("cx-accounts"),
  }));
}

async function checkRemotePathType(
  node: NodeConfig,
  targetPath: string,
): Promise<"file" | "dir" | "missing"> {
  if (node.protocol === "local") {
    const p = expandHome(targetPath);
    if (!existsSync(p)) return "missing";
    return statSync(p).isDirectory() ? "dir" : "file";
  }
  const res = await runOnNode(
    node,
    `P=${targetPath.startsWith("~") ? `"$HOME/${targetPath.slice(2)}"` : shellQuote(targetPath)}; if [ -d "$P" ]; then echo dir; elif [ -f "$P" ]; then echo file; else echo missing; fi`,
    { hostOnly: true, timeoutMs: 10_000 },
  );
  const out = res.stdout.trim();
  if (out === "dir" || out === "file") return out;
  return "missing";
}

function normalizeRemoteRsyncPath(node: NodeConfig, pathStr: string, isDir: boolean): string {
  // Replace leading ~/ with relative path for ssh/rsync (rsync resolves relative paths against remote $HOME)
  const clean = pathStr.startsWith("~/") ? pathStr.slice(2) : pathStr;
  return isDir ? `${clean.replace(/\/+$/, "")}/` : clean;
}

async function backupDestIfExists(
  destNode: NodeConfig,
  destPath: string,
  ts: string,
): Promise<string | undefined> {
  const kind = await checkRemotePathType(destNode, destPath);
  if (kind === "missing") return undefined;
  const bakPath = `${destPath}.bak-${ts}`;
  const expr = (p: string) => (p.startsWith("~/") ? `"$HOME/${p.slice(2)}"` : shellQuote(p));
  await runOnNode(
    destNode,
    `cp -a ${expr(destPath)} ${expr(bakPath)} && chmod -R go-rwx ${expr(bakPath)}`,
    { hostOnly: true, timeoutMs: 15_000 },
  );
  return bakPath;
}

async function ensureDestParentAndPerms(
  destNode: NodeConfig,
  destPath: string,
  isDir: boolean,
): Promise<void> {
  const expr = (p: string) => (p.startsWith("~/") ? `"$HOME/${p.slice(2)}"` : shellQuote(p));
  const mkdirTarget = isDir ? expr(destPath) : `$(dirname ${expr(destPath)})`;
  await runOnNode(destNode, `mkdir -p ${mkdirTarget}`, { hostOnly: true, timeoutMs: 10_000 });
}

async function hardenDestPerms(destNode: NodeConfig, destPath: string, isDir: boolean): Promise<void> {
  const expr = (p: string) => (p.startsWith("~/") ? `"$HOME/${p.slice(2)}"` : shellQuote(p));
  const mode = isDir ? "700" : "600";
  await runOnNode(destNode, `chmod -R go-rwx ${expr(destPath)} && chmod ${mode} ${expr(destPath)}`, {
    hostOnly: true,
    timeoutMs: 10_000,
  });
}

async function transferSinglePath(
  fromNode: NodeConfig,
  srcPath: string,
  toNode: NodeConfig,
  destPath: string,
  isDir: boolean,
): Promise<{ ok: boolean; stderr: string }> {
  // Case 1: local -> local
  if (fromNode.protocol === "local" && toNode.protocol === "local") {
    const s = expandHome(srcPath);
    const d = expandHome(destPath);
    mkdirSync(isDir ? d : dirname(d), { recursive: true });
    const res = await spawnCapture("rsync", [
      "-az",
      ...(isDir ? [`${s.replace(/\/+$/, "")}/`, `${d.replace(/\/+$/, "")}/`] : [s, d]),
    ]);
    return { ok: res.status === 0, stderr: res.stderr };
  }

  // Case 2: local -> remote
  if (fromNode.protocol === "local" && toNode.protocol !== "local") {
    const s = expandHome(srcPath);
    const sshHost = toNode.sshHost ?? toNode.id;
    const remoteSpec = `${sshHost}:${normalizeRemoteRsyncPath(toNode, destPath, isDir)}`;
    const res = await spawnCapture("rsync", [
      "-az",
      "-e",
      buildRsyncSshCmd(toNode),
      isDir ? `${s.replace(/\/+$/, "")}/` : s,
      remoteSpec,
    ]);
    return { ok: res.status === 0, stderr: cleanSshStderr(res.stderr) };
  }

  // Case 3: remote -> local
  if (fromNode.protocol !== "local" && toNode.protocol === "local") {
    const d = expandHome(destPath);
    mkdirSync(isDir ? d : dirname(d), { recursive: true });
    const sshHost = fromNode.sshHost ?? fromNode.id;
    const remoteSpec = `${sshHost}:${normalizeRemoteRsyncPath(fromNode, srcPath, isDir)}`;
    const res = await spawnCapture("rsync", [
      "-az",
      "-e",
      buildRsyncSshCmd(fromNode),
      remoteSpec,
      isDir ? `${d.replace(/\/+$/, "")}/` : d,
    ]);
    return { ok: res.status === 0, stderr: cleanSshStderr(res.stderr) };
  }

  // Case 4: remote -> remote via ephemeral 0700 temp relay (deleted immediately in finally)
  const relayDir = mkdtempSync(join(tmpdir(), "nu3-auth-relay-"));
  try {
    const relayItem = join(relayDir, basename(srcPath));
    const pull = await transferSinglePath(
      fromNode,
      srcPath,
      { ...toNode, protocol: "local" },
      relayItem,
      isDir,
    );
    if (!pull.ok) return pull;
    return await transferSinglePath(
      { ...fromNode, protocol: "local" },
      relayItem,
      toNode,
      destPath,
      isDir,
    );
  } finally {
    rmSync(relayDir, { recursive: true, force: true });
  }
}

/**
 * Inspects authentication status (metadata only — never prints raw tokens) across all
 * specified nodes and providers.
 */
export async function inspectClusterAuth(
  config: Nu3Config,
  opts: { nodes?: string[]; providers?: ProviderId[] } = {},
): Promise<ProviderAuthStatus[]> {
  const nodeList = (opts.nodes ?? Object.keys(config.nodes))
    .map((id) => config.nodes[id])
    .filter((n): n is NodeConfig => Boolean(n && n.enabled));
  const provList = opts.providers ?? [...ALL_PROVIDERS];

  const tasks: Array<Promise<ProviderAuthStatus>> = [];
  for (const node of nodeList) {
    for (const provider of provList) {
      tasks.push(inspectProviderAuthOnNode(node, provider));
    }
  }
  return await Promise.all(tasks);
}

/**
 * Safely moves/copies auth credentials for a provider from one node to another
 * (supporting container host bind-mounts, cx named accounts, automatic timestamped backups,
 * and strict 0600/0700 permissions).
 */
export async function transferAuth(
  config: Nu3Config,
  opts: AuthTransferOptions,
): Promise<AuthTransferResult> {
  const fromNode = getNodeOrThrow(config, opts.fromNode);
  const toNode = getNodeOrThrow(config, opts.toNode);
  if (fromNode.id === toNode.id) {
    return {
      ok: false,
      provider: opts.provider,
      fromNode: fromNode.id,
      toNode: toNode.id,
      dryRun: Boolean(opts.dryRun),
      items: [],
      error: "Source and destination nodes must be different.",
    };
  }

  const srcSet = resolveAuthFileSet(fromNode, opts.provider, {
    account: opts.account,
    includeExtra: opts.includeExtra,
  });
  const dstSet = resolveAuthFileSet(toNode, opts.provider, {
    account: opts.account,
    includeExtra: opts.includeExtra,
  });

  const ts = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const items: AuthTransferItemResult[] = [];
  let anyTransferred = false;

  for (let i = 0; i < srcSet.length; i++) {
    const src = srcSet[i];
    const dst = dstSet[i] ?? {
      label: src.label,
      path: join(dirname(dstSet[0].path), basename(src.path)),
      isDir: src.isDir,
    };

    const srcKind = await checkRemotePathType(fromNode, src.path);
    const sourceSpec = `${fromNode.id}:${src.path}`;
    const destSpec = `${toNode.id}:${dst.path}`;

    if (srcKind === "missing") {
      items.push({
        label: src.label,
        sourceSpec,
        destSpec,
        transferred: false,
        skippedReason: "not found on source node",
      });
      continue;
    }

    const isDir = srcKind === "dir";
    if (opts.dryRun) {
      items.push({
        label: src.label,
        sourceSpec,
        destSpec,
        transferred: false,
        skippedReason: "dry-run",
      });
      anyTransferred = true;
      continue;
    }

    await ensureDestParentAndPerms(toNode, dst.path, isDir);
    const backedUpTo =
      opts.backup !== false ? await backupDestIfExists(toNode, dst.path, ts) : undefined;
    const res = await transferSinglePath(fromNode, src.path, toNode, dst.path, isDir);
    if (!res.ok) {
      return {
        ok: false,
        provider: opts.provider,
        fromNode: fromNode.id,
        toNode: toNode.id,
        dryRun: false,
        items,
        error: `Failed transferring ${src.label} (${sourceSpec} -> ${destSpec}): ${res.stderr}`,
      };
    }
    await hardenDestPerms(toNode, dst.path, isDir);
    anyTransferred = true;
    items.push({
      label: src.label,
      sourceSpec,
      destSpec,
      backedUpTo,
      transferred: true,
    });
  }

  return {
    ok: anyTransferred,
    provider: opts.provider,
    fromNode: fromNode.id,
    toNode: toNode.id,
    dryRun: Boolean(opts.dryRun),
    items,
    error: anyTransferred
      ? undefined
      : `No auth files found on ${fromNode.id} for provider "${opts.provider}".`,
  };
}

export async function syncAuth(
  config: Nu3Config,
  opts: Omit<AuthTransferOptions, "toNode"> & { toNodes: string[] },
): Promise<AuthTransferResult[]> {
  return await Promise.all(
    opts.toNodes.map((toNode) => transferAuth(config, { ...opts, toNode })),
  );
}
