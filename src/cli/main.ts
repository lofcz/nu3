#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { inspectClusterAuth, syncAuth, transferAuth } from "../auth/index.ts";
import {
  buildDefaultConfig,
  discoverSshClusterNodes,
  GLOBAL_CONFIG_PATH,
  loadConfig,
  parseTargetSpec,
  resolveRoleTargets,
  saveConfig,
} from "../config.ts";
import { dispatchWorkload, runWorkloadPool } from "../distributor/index.ts";
import { probeCluster } from "../nodes/probe.ts";
import { execAgent, runFcxCompat } from "../providers/exec.ts";
import {
  ALL_PROVIDERS,
  type EffortLevel,
  type NodeConfig,
  type NodeObservation,
  type ProviderId,
  type RouteTarget,
  type WorkloadJob,
} from "../types.ts";

const USE_COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const C = {
  reset: USE_COLOR ? "\x1b[0m" : "",
  bold: USE_COLOR ? "\x1b[1m" : "",
  dim: USE_COLOR ? "\x1b[2m" : "",
  cyan: USE_COLOR ? "\x1b[36m" : "",
  green: USE_COLOR ? "\x1b[32m" : "",
  yellow: USE_COLOR ? "\x1b[33m" : "",
  red: USE_COLOR ? "\x1b[31m" : "",
  gray: USE_COLOR ? "\x1b[90m" : "",
};

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

function padR(s: string, w: number): string {
  const visible = stripAnsi(s);
  if (visible.length > w) {
    const plain = `${visible.slice(0, Math.max(1, w - 1))}…`;
    return plain;
  }
  return s + " ".repeat(Math.max(0, w - visible.length));
}

function usage(): string {
  return `${C.bold}nu3${C.reset} — DRY backbone, model router, auth token mover, observer & generic workload distributor
Supports: ${C.cyan}claude${C.reset}, ${C.cyan}agy${C.reset}, ${C.cyan}cx${C.reset} (codex-plus), ${C.cyan}codex${C.reset} across ${C.cyan}local / ssh / ssh+docker${C.reset} nodes.

${C.bold}Commands:${C.reset}
  nu3 init [--force]                              Initialize ~/.config/nu3/config.json (auto-discovers SSH nodes)
  nu3 status | observe [--nodes a,b] [--no-quota] [--watch <sec>] [--json]
                                                  Observe nodes, CLIs, cx vs codex capabilities, auth & quotas
  nu3 provider list [--json]                      Show providers (enabled/disabled, defaults, notes)
  nu3 provider enable|disable <claude|agy|cx|codex>
                                                  Instantly toggle a provider on/off across all roles
  nu3 provider default <provider> <model> [--effort <lvl>]
                                                  Set default model/effort for a provider
  nu3 route list [--json]                         Show role -> ordered provider:model fallback chains
  nu3 route set <role> <provider:model> [--effort e] [--profile p] [--account a] [--node n] [--project]
                                                  Replace primary target for a role (1-command model switch!)
  nu3 route add-fallback <role> <provider:model> [--effort e] [--profile p] [--account a] [--project]
                                                  Append a fallback target to a role
  nu3 route resolve <role> [--provider p] [--json]
                                                  Show the active resolved target chain for a role
  nu3 auth status [--nodes a,b] [--providers p] [--json]
                                                  Inspect auth metadata across nodes (never prints secrets)
  nu3 auth push <provider> <toNode> [--from local] [--account <name>] [--all] [--dry-run]
  nu3 auth pull <provider> <fromNode> [--to local] [--account <name>] [--all] [--dry-run]
  nu3 auth sync <provider> --from <node> --to <n1,n2> [--account <name>] [--all] [--dry-run]
  nu3 nodes list | probe [--nodes a,b] [--no-quota] [--json]
  nu3 nodes enable|disable <nodeId>               Enable or disable a cluster node
  nu3 exec [--role core] [--provider p] [--model m] [--effort e] [--image f] [--json-schema f] [--resume id] [--json] <prompt>
  nu3 fcx exec ...                                Drop-in fcx/acx compatibility shim routed via nu3
  nu3 dispatch [--node n] [--provider p] [--cap c1,c2] [--sync-root r --sync-subpath s] [--pull-interval 15] -- <cmd>
  nu3 pool <jobs.json|jobs.jsonl> [--concurrency N] [--nodes a,b] [--json]
  nu3 config show | path                          Inspect merged config or active config file paths
`;
}

function getFlag(args: string[], names: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    for (const name of names) {
      if (a === name) return args[i + 1];
      if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
    }
  }
  return undefined;
}

function getMultiFlag(args: string[], names: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    for (const name of names) {
      if (a === name && args[i + 1] !== undefined) out.push(args[++i]);
      else if (a.startsWith(`${name}=`)) out.push(a.slice(name.length + 1));
    }
  }
  return out;
}

function hasFlag(args: string[], names: string[]): boolean {
  return args.some((a) => names.includes(a));
}

function stripFlags(args: string[], valueFlags: string[], boolFlags: string[]): string[] {
  const out: string[] = [];
  const valSet = new Set(valueFlags);
  const boolSet = new Set(boolFlags);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    const eq = a.indexOf("=");
    const flag = eq >= 0 ? a.slice(0, eq) : a;
    if (valSet.has(flag)) {
      if (eq < 0) i++;
      continue;
    }
    if (boolSet.has(flag)) continue;
    out.push(a);
  }
  return out;
}

function validateProvider(raw: string | undefined): ProviderId {
  if (!raw || !ALL_PROVIDERS.includes(raw as ProviderId)) {
    throw new Error(`Invalid provider "${raw ?? ""}". Expected one of: ${ALL_PROVIDERS.join(", ")}`);
  }
  return raw as ProviderId;
}

function renderClusterObservation(observations: NodeObservation[], sources: string[]): void {
  console.log("");
  console.log(`${C.bold}${C.cyan}nu3 Cluster & Provider Observatory${C.reset}  ${C.dim}(config: ${sources.join(" → ")})${C.reset}`);
  console.log(`${C.gray}${"═".repeat(102)}${C.reset}`);

  for (const obs of observations) {
    const statusIcon = !obs.enabled
      ? `${C.gray}○ disabled${C.reset}`
      : !obs.reachable
        ? `${C.red}✗ offline${C.reset}`
        : obs.healthy
          ? `${C.green}● online${C.reset}`
          : `${C.yellow}▲ degraded${C.reset}`;
    const gpuStr = obs.gpus?.length ? `  ${C.cyan}[${obs.gpus.length}× ${obs.gpus[0]}]${C.reset}` : "";
    const meta = obs.reachable
      ? `${obs.protocol} · ${obs.latencyMs}ms · slots ${obs.activeJobs}/${obs.maxSlots}${obs.loadAvg ? ` · load ${obs.loadAvg}` : ""}`
      : `${obs.protocol} · ${obs.error ?? "unreachable"}`;

    console.log(`\n${C.bold}${obs.nodeId}${C.reset}  ${statusIcon}  ${C.dim}${meta}${C.reset}${gpuStr}`);
    if (obs.capabilities.length > 0) {
      console.log(`  ${C.dim}caps:${C.reset} ${obs.capabilities.join(", ")}`);
    }
    if (obs.healthChecks.length > 0) {
      const hc = obs.healthChecks
        .map((h) => `${h.ok ? C.green + "✓" : C.yellow + "✗"}${C.reset} ${h.name} (${h.detail})`)
        .join("  ");
      console.log(`  ${C.dim}health:${C.reset} ${hc}`);
    }

    if (obs.reachable) {
      for (const p of ALL_PROVIDERS) {
        const po = obs.providers[p];
        if (!po) continue;
        const en = po.enabled ? "" : `${C.gray}[DISABLED]${C.reset} `;
        const inst = po.installed
          ? `${C.green}✓${C.reset} ${padR(po.version || "installed", 22)}`
          : `${C.gray}— not installed       ${C.reset}`;
        const authBadge = po.auth.authenticated
          ? `${C.green}auth:${po.auth.subscription || po.auth.method || "ok"}${po.auth.accounts?.length ? ` (${po.auth.accounts.length} accts)` : ""}${C.reset}`
          : `${C.yellow}no-auth${C.reset}`;
        const quotaBadge = po.quota
          ? po.quota.available
            ? `${C.cyan}quota:${po.quota.reason}${C.reset}`
            : `${C.red}quota:${po.quota.reason}${C.reset}`
          : "";
        const capHint =
          p === "cx" && po.capabilities.multiAccount
            ? `${C.dim}[codex+ multi-acct/wire]${C.reset}`
            : p === "codex"
              ? `${C.dim}[upstream]${C.reset}`
              : "";
        const procs = po.activeProcesses > 0 ? ` ${C.yellow}active:${po.activeProcesses}${C.reset}` : "";
        console.log(
          `  ${padR(p, 7)} ${en}${inst} ${padR(authBadge, 30)} ${quotaBadge} ${capHint}${procs}`,
        );
      }
    }
  }
  console.log("");
}

async function cmdInit(args: string[]): Promise<void> {
  const force = hasFlag(args, ["--force"]);
  if (existsSync(GLOBAL_CONFIG_PATH) && !force) {
    console.log(`Config already exists at ${GLOBAL_CONFIG_PATH} (pass --force to overwrite).`);
    return;
  }
  const cfg = buildDefaultConfig();
  const discovered = discoverSshClusterNodes();
  cfg.nodes = { ...cfg.nodes, ...discovered };
  const saved = saveConfig(cfg, GLOBAL_CONFIG_PATH);
  console.log(`Initialized nu3 config at ${saved}`);
  console.log(`  Providers: ${ALL_PROVIDERS.join(", ")}`);
  console.log(`  Nodes:     ${Object.keys(cfg.nodes).join(", ")}`);
  console.log(`  Roles:     ${Object.keys(cfg.roles).join(", ")}`);
}

async function cmdObserve(args: string[]): Promise<void> {
  const loaded = loadConfig();
  const nodesRaw = getFlag(args, ["--nodes"]);
  const nodes = nodesRaw ? nodesRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  const includeQuota = !hasFlag(args, ["--no-quota"]);
  const json = hasFlag(args, ["--json"]);
  const watchRaw = getFlag(args, ["--watch"]);
  const watchSec = watchRaw ? Math.max(2, Number(watchRaw) || 10) : 0;

  const runOnce = async () => {
    const observations = await probeCluster(loaded.config, { nodes, includeQuota });
    if (json) {
      console.log(JSON.stringify({ sources: loaded.sources, observations }, null, 2));
    } else {
      if (watchSec > 0 && process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[H");
      renderClusterObservation(observations, loaded.sources);
    }
  };

  await runOnce();
  if (watchSec > 0) {
    setInterval(() => {
      void runOnce();
    }, watchSec * 1000);
    await new Promise(() => {});
  }
}

async function cmdProvider(args: string[]): Promise<void> {
  const sub = args[0] ?? "list";
  const json = hasFlag(args, ["--json"]);
  const loaded = loadConfig();
  const targetFile = hasFlag(args, ["--project"]) && loaded.projectPath ? loaded.projectPath : loaded.globalPath;

  if (sub === "list") {
    if (json) {
      console.log(JSON.stringify(loaded.config.providers, null, 2));
      return;
    }
    console.log(`\n${C.bold}Providers${C.reset} ${C.dim}(${loaded.sources.join(" → ")})${C.reset}`);
    for (const p of ALL_PROVIDERS) {
      const pc = loaded.config.providers[p];
      const badge = pc.enabled ? `${C.green}ENABLED ${C.reset}` : `${C.red}DISABLED${C.reset}`;
      console.log(
        `  ${padR(p, 7)} ${badge}  default=${padR(pc.defaultModel ?? "-", 24)} effort=${padR(pc.defaultEffort ?? "-", 7)} ${C.dim}${pc.note ?? ""}${C.reset}`,
      );
    }
    console.log("");
    return;
  }

  if (sub === "enable" || sub === "disable") {
    const p = validateProvider(args[1]);
    loaded.config.providers[p] = {
      ...loaded.config.providers[p],
      enabled: sub === "enable",
    };
    const saved = saveConfig(loaded.config, targetFile);
    console.log(`${sub === "enable" ? C.green + "Enabled" : C.yellow + "Disabled"}${C.reset} provider "${p}" in ${saved}`);
    return;
  }

  if (sub === "default") {
    const p = validateProvider(args[1]);
    const model = args[2];
    if (!model) throw new Error("Usage: nu3 provider default <provider> <model> [--effort <lvl>]");
    const effort = getFlag(args, ["--effort"]) as EffortLevel | undefined;
    loaded.config.providers[p] = {
      ...loaded.config.providers[p],
      defaultModel: model,
      ...(effort ? { defaultEffort: effort } : {}),
    };
    const saved = saveConfig(loaded.config, targetFile);
    console.log(`Updated default for "${p}" -> ${model}${effort ? ` (effort=${effort})` : ""} in ${saved}`);
    return;
  }

  throw new Error(`Unknown provider subcommand "${sub}". Use: list, enable, disable, default`);
}

async function cmdRoute(args: string[]): Promise<void> {
  const sub = args[0] ?? "list";
  const json = hasFlag(args, ["--json"]);
  const loaded = loadConfig();
  const targetFile = hasFlag(args, ["--project"]) && loaded.projectPath ? loaded.projectPath : loaded.globalPath;

  if (sub === "list") {
    if (json) {
      console.log(JSON.stringify(loaded.config.roles, null, 2));
      return;
    }
    console.log(`\n${C.bold}Role Routes${C.reset} ${C.dim}(ordered primary → fallbacks; disabled providers skipped automatically)${C.reset}`);
    for (const [role, rcfg] of Object.entries(loaded.config.roles)) {
      const chain = rcfg.targets
        .map((t) => {
          const en = loaded.config.providers[t.provider]?.enabled;
          const label = `${t.provider}:${t.model}${t.effort ? `@${t.effort}` : ""}${t.profile ? `[p:${t.profile}]` : ""}${t.account ? `[acct:${t.account}]` : ""}`;
          return en ? `${C.cyan}${label}${C.reset}` : `${C.gray}${label}(off)${C.reset}`;
        })
        .join(` ${C.gray}→${C.reset} `);
      console.log(`  ${C.bold}${padR(role, 10)}${C.reset} ${chain}`);
    }
    console.log("");
    return;
  }

  if (sub === "resolve") {
    const role = args[1] ?? "core";
    const provider = getFlag(args, ["--provider"]) as ProviderId | undefined;
    const targets = resolveRoleTargets(loaded.config, role, { provider });
    if (json) {
      console.log(JSON.stringify({ role, active: targets[0], fallbacks: targets.slice(1) }, null, 2));
    } else {
      const primary = targets[0];
      console.log(
        `${C.bold}${role}${C.reset} → ${C.green}${primary.provider}:${primary.model}${C.reset}${primary.effort ? ` (effort=${primary.effort})` : ""}${primary.profile ? ` (profile=${primary.profile})` : ""}${primary.account ? ` (account=${primary.account})` : ""}`,
      );
      if (targets.length > 1) {
        console.log(
          `  ${C.dim}fallbacks: ${targets.slice(1).map((t) => `${t.provider}:${t.model}`).join(" → ")}${C.reset}`,
        );
      }
    }
    return;
  }

  if (sub === "set" || sub === "add-fallback") {
    const pos = stripFlags(
      args.slice(1),
      ["--effort", "--profile", "--account", "--node"],
      ["--project", "--json"],
    );
    const role = pos[0];
    const spec = pos[1];
    if (!role || !spec) {
      throw new Error(`Usage: nu3 route ${sub} <role> <provider:model> [--effort e] [--profile p] [--account a] [--node n]`);
    }
    const { provider, model } = parseTargetSpec(spec);
    const entry: RouteTarget = {
      provider,
      model,
      ...(getFlag(args, ["--effort"]) ? { effort: getFlag(args, ["--effort"]) as EffortLevel } : {}),
      ...(getFlag(args, ["--profile"]) ? { profile: getFlag(args, ["--profile"]) } : {}),
      ...(getFlag(args, ["--account"]) ? { account: getFlag(args, ["--account"]) } : {}),
      ...(getFlag(args, ["--node"]) ? { node: getFlag(args, ["--node"]) } : {}),
    };

    const existing = loaded.config.roles[role] ?? { targets: [] };
    if (sub === "set") {
      // Put new target first and keep other unique provider:model fallbacks after it
      const rest = existing.targets.filter(
        (t) => !(t.provider === entry.provider && t.model === entry.model),
      );
      loaded.config.roles[role] = { ...existing, targets: [entry, ...rest] };
    } else {
      loaded.config.roles[role] = { ...existing, targets: [...existing.targets, entry] };
    }
    const saved = saveConfig(loaded.config, targetFile);
    console.log(`Updated role "${role}" (${sub}: ${provider}:${model}) in ${saved}`);
    return;
  }

  throw new Error(`Unknown route subcommand "${sub}". Use: list, set, add-fallback, resolve`);
}

async function cmdAuth(args: string[]): Promise<void> {
  const sub = args[0] ?? "status";
  const json = hasFlag(args, ["--json"]);
  const loaded = loadConfig();

  if (sub === "status") {
    const nodesRaw = getFlag(args, ["--nodes"]);
    const provsRaw = getFlag(args, ["--providers"]);
    const rows = await inspectClusterAuth(loaded.config, {
      nodes: nodesRaw ? nodesRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      providers: provsRaw
        ? (provsRaw.split(",").map((s) => validateProvider(s.trim())) as ProviderId[])
        : undefined,
    });
    if (json) {
      console.log(JSON.stringify(rows, null, 2));
      return;
    }
    console.log(`\n${C.bold}Cluster Auth Status${C.reset} ${C.dim}(metadata only — secrets are never printed)${C.reset}`);
    for (const r of rows) {
      const badge = r.authenticated
        ? `${C.green}✓ AUTH${C.reset}`
        : `${C.gray}— none${C.reset}`;
      const details = [
        r.method,
        r.subscription,
        r.tier,
        r.accounts?.length ? `accounts=[${r.accounts.join(",")}]${r.activeAccount ? `(active:${r.activeAccount})` : ""}` : "",
        r.profiles?.length ? `profiles=[${r.profiles.join(",")}]` : "",
        r.expiresAt ? `exp=${r.expiresAt.slice(0, 16)}` : "",
        r.note,
      ]
        .filter(Boolean)
        .join(" · ");
      console.log(`  ${padR(r.nodeId, 10)} ${padR(r.provider, 7)} ${badge}  ${details}`);
    }
    console.log("");
    return;
  }

  if (sub === "push" || sub === "pull") {
    const pos = stripFlags(args.slice(1), ["--from", "--to", "--account"], ["--all", "--dry-run", "--no-backup", "--json"]);
    const provider = validateProvider(pos[0]);
    const peer = pos[1];
    if (!peer) throw new Error(`Usage: nu3 auth ${sub} <provider> <node> [--account <name>] [--all] [--dry-run]`);
    const fromNode = sub === "push" ? (getFlag(args, ["--from"]) ?? "local") : peer;
    const toNode = sub === "push" ? peer : (getFlag(args, ["--to"]) ?? "local");
    const res = await transferAuth(loaded.config, {
      provider,
      fromNode,
      toNode,
      account: getFlag(args, ["--account"]),
      includeExtra: hasFlag(args, ["--all"]),
      backup: !hasFlag(args, ["--no-backup"]),
      dryRun: hasFlag(args, ["--dry-run"]),
    });
    if (json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `${res.ok ? C.green + "✓" : C.red + "✗"}${C.reset} auth ${sub} ${provider}: ${fromNode} → ${toNode}${res.dryRun ? " (DRY RUN)" : ""}`,
      );
      for (const it of res.items) {
        console.log(
          `  - ${it.label}: ${it.sourceSpec} → ${it.destSpec} ${it.transferred ? `${C.green}OK${C.reset}` : `${C.yellow}${it.skippedReason}${C.reset}`}${it.backedUpTo ? ` (backup: ${it.backedUpTo})` : ""}`,
        );
      }
      if (res.error) console.error(`  Error: ${res.error}`);
    }
    if (!res.ok) process.exit(1);
    return;
  }

  if (sub === "sync") {
    const pos = stripFlags(args.slice(1), ["--from", "--to", "--account"], ["--all", "--dry-run", "--no-backup", "--json"]);
    const provider = validateProvider(pos[0]);
    const fromNode = getFlag(args, ["--from"]) ?? "local";
    const toRaw = getFlag(args, ["--to"]);
    if (!toRaw) throw new Error("Usage: nu3 auth sync <provider> --from <node> --to <n1,n2> [--all] [--dry-run]");
    const toNodes = toRaw.split(",").map((s) => s.trim()).filter(Boolean);
    const results = await syncAuth(loaded.config, {
      provider,
      fromNode,
      toNodes,
      account: getFlag(args, ["--account"]),
      includeExtra: hasFlag(args, ["--all"]),
      backup: !hasFlag(args, ["--no-backup"]),
      dryRun: hasFlag(args, ["--dry-run"]),
    });
    if (json) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      for (const res of results) {
        console.log(
          `${res.ok ? C.green + "✓" : C.red + "✗"}${C.reset} ${res.provider}: ${res.fromNode} → ${res.toNode}${res.error ? ` (${res.error})` : ""}`,
        );
      }
    }
    if (results.some((r) => !r.ok)) process.exit(1);
    return;
  }

  throw new Error(`Unknown auth subcommand "${sub}". Use: status, push, pull, sync`);
}

async function cmdNodes(args: string[]): Promise<void> {
  const sub = args[0] ?? "list";
  const json = hasFlag(args, ["--json"]);
  const loaded = loadConfig();

  if (sub === "list") {
    if (json) {
      console.log(JSON.stringify(loaded.config.nodes, null, 2));
      return;
    }
    console.log(`\n${C.bold}Cluster Nodes${C.reset}`);
    for (const n of Object.values(loaded.config.nodes)) {
      const badge = n.enabled ? `${C.green}ON ${C.reset}` : `${C.gray}OFF${C.reset}`;
      console.log(
        `  ${padR(n.id, 10)} ${badge} ${padR(n.protocol, 11)} prio=${padR(String(n.priority), 4)} slots=${padR(String(n.maxSlots), 3)} caps=[${n.capabilities.join(",")}]`,
      );
    }
    console.log("");
    return;
  }

  if (sub === "probe") {
    await cmdObserve(args.slice(1));
    return;
  }

  if (sub === "enable" || sub === "disable") {
    const id = args[1];
    if (!id || !loaded.config.nodes[id]) {
      throw new Error(`Unknown node "${id ?? ""}". Configured: ${Object.keys(loaded.config.nodes).join(", ")}`);
    }
    loaded.config.nodes[id] = { ...loaded.config.nodes[id], enabled: sub === "enable" };
    const saved = saveConfig(loaded.config, loaded.globalPath);
    console.log(`${sub === "enable" ? "Enabled" : "Disabled"} node "${id}" in ${saved}`);
    return;
  }

  if (sub === "add") {
    const file = args[1];
    if (!file || !existsSync(file)) throw new Error("Usage: nu3 nodes add <node-config.json>");
    const nodeCfg = JSON.parse(readFileSync(file, "utf8")) as NodeConfig;
    if (!nodeCfg.id || !nodeCfg.protocol) throw new Error("Node JSON must define `id` and `protocol`.");
    loaded.config.nodes[nodeCfg.id] = nodeCfg;
    const saved = saveConfig(loaded.config, loaded.globalPath);
    console.log(`Added/updated node "${nodeCfg.id}" in ${saved}`);
    return;
  }

  throw new Error(`Unknown nodes subcommand "${sub}". Use: list, probe, enable, disable, add`);
}

async function cmdExec(args: string[]): Promise<void> {
  const pos = stripFlags(
    args,
    [
      "--role",
      "--provider",
      "--model",
      "--effort",
      "--profile",
      "--account",
      "--cwd",
      "-i",
      "--image",
      "--add-dir",
      "--json-schema",
      "-o",
      "--output",
      "--resume",
      "--idle-timeout-ms",
      "--stage-timeout-ms",
      "--label",
    ],
    ["--json", "--stream-json", "--no-fallback"],
  );
  let prompt = pos.join(" ").trim();
  if (!prompt || prompt === "-") {
    prompt = readFileSync(0, "utf8");
  }

  const providerFlag = getFlag(args, ["--provider"]);
  const res = await execAgent({
    prompt,
    role: getFlag(args, ["--role"]) ?? "core",
    provider: providerFlag ? validateProvider(providerFlag) : undefined,
    model: getFlag(args, ["--model"]),
    effort: getFlag(args, ["--effort"]) as EffortLevel | undefined,
    profile: getFlag(args, ["--profile"]),
    account: getFlag(args, ["--account"]),
    cwd: getFlag(args, ["--cwd"]),
    images: getMultiFlag(args, ["-i", "--image"]),
    addDirs: getMultiFlag(args, ["--add-dir"]),
    jsonSchemaPath: getFlag(args, ["--json-schema"]),
    outputFile: getFlag(args, ["-o", "--output"]),
    resumeThreadId: getFlag(args, ["--resume"]),
    idleTimeoutMs: getFlag(args, ["--idle-timeout-ms"]) ? Number(getFlag(args, ["--idle-timeout-ms"])) : undefined,
    stageTimeoutMs: getFlag(args, ["--stage-timeout-ms"]) ? Number(getFlag(args, ["--stage-timeout-ms"])) : undefined,
    streamJson: hasFlag(args, ["--stream-json"]),
    noFallback: hasFlag(args, ["--no-fallback"]),
    label: getFlag(args, ["--label"]),
  });

  if (hasFlag(args, ["--json"])) {
    console.log(JSON.stringify(res, null, 2));
  } else if (!hasFlag(args, ["--stream-json"])) {
    if (res.text) console.log(res.text);
    if (!res.ok) console.error(`[nu3 exec] failed (${res.provider}:${res.model}): ${res.error ?? res.status}`);
  }
  if (!res.ok) process.exit(res.exitCode || 1);
}

async function cmdDispatch(args: string[]): Promise<void> {
  const loaded = loadConfig();
  const dashIdx = args.indexOf("--");
  const flagPart = dashIdx >= 0 ? args.slice(0, dashIdx) : args;
  const cmdPart = dashIdx >= 0 ? args.slice(dashIdx + 1) : stripFlags(args, ["--node", "--provider", "--cap", "--sync-root", "--sync-subpath", "--pull-interval", "--timeout-sec", "--id", "--kill-pattern"], ["--json"]);
  const command = cmdPart.join(" ").trim();
  if (!command) {
    throw new Error("Usage: nu3 dispatch [--node n] [--provider p] [--cap c1,c2] -- <shell command>");
  }
  const capsRaw = getFlag(flagPart, ["--cap"]);
  const provRaw = getFlag(flagPart, ["--provider"]);
  const res = await dispatchWorkload(
    loaded.config,
    {
      id: getFlag(flagPart, ["--id"]) ?? `job-${Date.now()}`,
      command,
      node: getFlag(flagPart, ["--node"]),
      requiredProvider: provRaw ? validateProvider(provRaw) : undefined,
      requiredCapabilities: capsRaw ? capsRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      syncRoot: getFlag(flagPart, ["--sync-root"]),
      syncSubpath: getFlag(flagPart, ["--sync-subpath"]),
      syncPullIntervalSec: getFlag(flagPart, ["--pull-interval"])
        ? Number(getFlag(flagPart, ["--pull-interval"]))
        : undefined,
      timeoutMs: getFlag(flagPart, ["--timeout-sec"])
        ? Number(getFlag(flagPart, ["--timeout-sec"])) * 1000
        : undefined,
      killPattern: getFlag(flagPart, ["--kill-pattern"]),
    },
    { onLog: (m) => !hasFlag(flagPart, ["--json"]) && console.error(m) },
  );

  if (hasFlag(flagPart, ["--json"])) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    if (res.stdoutTail) console.log(res.stdoutTail);
    if (res.stderrTail) console.error(res.stderrTail);
    console.error(
      `[nu3 dispatch] ${res.ok ? "OK" : "FAILED"} on ${res.nodeId} in ${res.durationSec.toFixed(1)}s (exit ${res.exitCode})`,
    );
  }
  if (!res.ok) process.exit(res.exitCode || 1);
}

async function cmdPool(args: string[]): Promise<void> {
  const loaded = loadConfig();
  const pos = stripFlags(args, ["--concurrency", "--nodes"], ["--json"]);
  const file = pos[0];
  if (!file || !existsSync(file)) {
    throw new Error("Usage: nu3 pool <jobs.json|jobs.jsonl> [--concurrency N] [--nodes a,b] [--json]");
  }
  const raw = readFileSync(resolve(file), "utf8").trim();
  const jobs: WorkloadJob[] = raw.startsWith("[")
    ? (JSON.parse(raw) as WorkloadJob[])
    : raw
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as WorkloadJob);

  const concRaw = getFlag(args, ["--concurrency"]);
  const nodesRaw = getFlag(args, ["--nodes"]);
  const json = hasFlag(args, ["--json"]);

  const results = await runWorkloadPool(loaded.config, jobs, {
    concurrency: concRaw ? Number(concRaw) : undefined,
    nodes: nodesRaw ? nodesRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    onProgress: (ev) => {
      if (json || ev.phase === "start") return;
      console.log(
        `[pool] ${ev.completed}/${ev.total} ${ev.phase.toUpperCase().padEnd(6)} ${ev.jobId} @ ${ev.nodeId} (${ev.result?.durationSec.toFixed(1)}s)`,
      );
    },
  });

  if (json) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    const ok = results.filter((r) => r.ok).length;
    console.log(`[pool] Finished: ${ok}/${results.length} succeeded.`);
  }
  if (results.some((r) => !r.ok)) process.exit(1);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    console.log(usage());
    return;
  }

  switch (cmd) {
    case "init":
      await cmdInit(argv.slice(1));
      break;
    case "status":
    case "observe":
    case "quota":
      await cmdObserve(argv.slice(1));
      break;
    case "provider":
    case "providers":
      await cmdProvider(argv.slice(1));
      break;
    case "route":
    case "routes":
      await cmdRoute(argv.slice(1));
      break;
    case "auth":
      await cmdAuth(argv.slice(1));
      break;
    case "node":
    case "nodes":
      await cmdNodes(argv.slice(1));
      break;
    case "exec":
    case "run":
      await cmdExec(argv.slice(1));
      break;
    case "fcx": {
      const code = await runFcxCompat(argv.slice(1));
      process.exit(code);
      break;
    }
    case "dispatch":
      await cmdDispatch(argv.slice(1));
      break;
    case "pool":
      await cmdPool(argv.slice(1));
      break;
    case "config": {
      const loaded = loadConfig();
      if (argv[1] === "path") {
        console.log(JSON.stringify({ globalPath: loaded.globalPath, projectPath: loaded.projectPath, sources: loaded.sources }, null, 2));
      } else {
        console.log(JSON.stringify(loaded.config, null, 2));
      }
      break;
    }
    default:
      throw new Error(`Unknown command "${cmd}". Run \`nu3 --help\` for usage.`);
  }
}

main().catch((err) => {
  console.error(`${C.red}nu3 error:${C.reset} ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
