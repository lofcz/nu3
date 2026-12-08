import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  ALL_PROVIDERS,
  type NodeConfig,
  type Nu3Config,
  type ProviderConfig,
  type ProviderId,
  type RoleRouteConfig,
  type RouteTarget,
} from "./types.ts";

export const GLOBAL_CONFIG_DIR = join(
  process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
  "nu3",
);
export const GLOBAL_CONFIG_PATH = join(GLOBAL_CONFIG_DIR, "config.json");
export const DEFAULT_USAGE_LOG_PATH = join(GLOBAL_CONFIG_DIR, "usage.jsonl");
export const PROJECT_CONFIG_FILENAME = "nu3.json";

export function expandHome(input: string): string {
  if (input === "~") return homedir();
  if (input.startsWith("~/")) return join(homedir(), input.slice(2));
  return input;
}

export function buildDefaultConfig(): Nu3Config {
  const home = homedir();
  return {
    version: 1,
    usageLogPath: DEFAULT_USAGE_LOG_PATH,
    defaultNodeOrder: ["winpc", "mlserver", "local"],
    providers: {
      agy: {
        enabled: true,
        bin: "agy",
        defaultModel: "gemini-4-neon-high",
        defaultEffort: "high",
        priority: 100,
        note: "Antigravity CLI (Gemini 4 Neon/Hydrogen)",
      },
      claude: {
        enabled: true,
        bin: "claude",
        defaultModel: "claude-opus-4-6",
        defaultEffort: "high",
        priority: 90,
        note: "Claude Code CLI",
      },
      cx: {
        enabled: true,
        bin: "cx",
        defaultModel: "gpt-6.1-sol",
        defaultEffort: "low",
        defaultAccount: "auto",
        priority: 80,
        note: "Codex-Plus fork (multi-account, custom wire APIs, profiles, workflows)",
      },
      codex: {
        enabled: true,
        bin: "codex",
        defaultModel: "gpt-6.1-sol",
        defaultEffort: "low",
        priority: 60,
        note: "Upstream OpenAI Codex CLI",
      },
    },
    roles: {
      core: {
        description: "Primary high-capability authoring, spec, and build tasks",
        idleTimeoutMs: 900_000,
        stageTimeoutMs: 2_400_000,
        targets: [
          { provider: "agy", model: "gemini-4-neon-high", effort: "high" },
          { provider: "claude", model: "claude-opus-4-6", effort: "high" },
          { provider: "cx", model: "gpt-6.1-sol", effort: "medium", account: "auto" },
          { provider: "codex", model: "gpt-6.1-sol", effort: "medium" },
        ],
      },
      aux: {
        description: "Fast auxiliary passes (remix, deslop, solve, QA, visual pruning)",
        idleTimeoutMs: 600_000,
        stageTimeoutMs: 900_000,
        targets: [
          { provider: "agy", model: "gemini-4-hydrogen-low", effort: "low" },
          { provider: "claude", model: "claude-sonnet-4-6", effort: "low" },
          { provider: "cx", model: "gpt-6.1-terra", effort: "low", account: "auto" },
          { provider: "codex", model: "gpt-6.1-terra", effort: "low" },
        ],
      },
      infer: {
        description: "Structured JSON metadata & catalog description inference",
        idleTimeoutMs: 300_000,
        stageTimeoutMs: 600_000,
        targets: [
          { provider: "agy", model: "gemini-4-neon-low", effort: "low" },
          { provider: "claude", model: "claude-sonnet-4-6", effort: "low" },
          { provider: "cx", model: "gpt-6.1-terra", effort: "low", account: "auto" },
        ],
      },
      cluster: {
        description: "Fast query clustering & classification",
        idleTimeoutMs: 180_000,
        stageTimeoutMs: 300_000,
        targets: [
          { provider: "cx", model: "haiku", profile: "haiku" },
          { provider: "claude", model: "claude-haiku-4-5", effort: "low" },
          { provider: "agy", model: "gemini-4-hydrogen-low", effort: "low" },
        ],
      },
      deep: {
        description: "Maximum-depth reasoning, debugging, and architectural analysis",
        idleTimeoutMs: 900_000,
        stageTimeoutMs: 2_400_000,
        targets: [
          { provider: "claude", model: "claude-opus-4-6", effort: "max" },
          { provider: "agy", model: "gemini-4-neon-xhigh", effort: "xhigh" },
          { provider: "cx", model: "gpt-6.1-sol", effort: "high", account: "auto" },
        ],
      },
    },
    nodes: {
      local: {
        id: "local",
        description: "Local workstation / laptop",
        enabled: true,
        protocol: "local",
        priority: 50,
        maxSlots: 8,
        capabilities: ["local", "interactive", "observatory", "prep", "ssd"],
        providers: {
          agy: "agy",
          claude: "claude",
          cx: "cx",
          codex: "codex",
        },
        authPaths: {
          claude: {
            hostPath: join(home, ".claude", ".credentials.json"),
          },
          agy: {
            hostPath: join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
          },
          cx: {
            hostPath: join(home, ".codex", "auth.json"),
            extraPaths: [
              join(home, ".codex", "cx-accounts"),
              join(home, ".codex", "cx-account-quota.json"),
              join(home, ".codex", "config.toml"),
            ],
          },
          codex: {
            hostPath: join(home, ".codex", "auth.json"),
            extraPaths: [join(home, ".codex", "config.toml")],
          },
        },
      },
    },
  };
}

/**
 * Discovers SSH hosts from ~/.ssh/config so `nu3 init` produces an immediately usable
 * multi-node JSON topology without hardcoding machine-specific paths.
 */
export function discoverSshClusterNodes(): Record<string, NodeConfig> {
  const sshConfigPath = join(homedir(), ".ssh", "config");
  const discovered: Record<string, NodeConfig> = {};
  if (!existsSync(sshConfigPath)) return discovered;

  const raw = readFileSync(sshConfigPath, "utf8");
  let currentHosts: string[] = [];
  const hostMeta = new Map<string, { hostName?: string; user?: string; port?: number }>();

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const hostMatch = trimmed.match(/^Host\s+(.+)$/i);
    if (hostMatch) {
      currentHosts = hostMatch[1]
        .trim()
        .split(/\s+/)
        .filter((h) => h && !h.includes("*") && !h.includes("?"));
      for (const h of currentHosts) {
        if (!hostMeta.has(h)) hostMeta.set(h, {});
      }
      continue;
    }
    if (currentHosts.length === 0) continue;
    const kv = trimmed.match(/^(\S+)\s+(.+)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const val = kv[2].trim();
    for (const h of currentHosts) {
      const entry = hostMeta.get(h)!;
      if (key === "hostname") entry.hostName = val;
      else if (key === "user") entry.user = val;
      else if (key === "port" && /^\d+$/.test(val)) entry.port = Number(val);
    }
  }

  for (const [hostId, meta] of hostMeta.entries()) {
    discovered[hostId] = {
      id: hostId,
      description: `Discovered SSH node (${meta.user ? `${meta.user}@` : ""}${meta.hostName ?? hostId})`,
      enabled: true,
      protocol: "ssh",
      sshHost: hostId,
      ...(meta.port ? { sshPort: meta.port } : {}),
      extraPath: ["$HOME/.local/bin", "$HOME/.bun/bin"],
      priority: 75,
      maxSlots: 16,
      capabilities: ["ssh", "remote"],
      providers: {
        claude: true,
        agy: true,
        cx: true,
        codex: true,
      },
      authPaths: {
        claude: { hostPath: "~/.claude/.credentials.json" },
        agy: { hostPath: "~/.gemini/antigravity-cli/antigravity-oauth-token" },
        cx: {
          hostPath: "~/.codex/auth.json",
          extraPaths: ["~/.codex/cx-accounts", "~/.codex/config.toml"],
        },
        codex: {
          hostPath: "~/.codex/auth.json",
          extraPaths: ["~/.codex/config.toml"],
        },
      },
    };
  }

  return discovered;
}

export function findProjectConfigPath(startDir: string = process.cwd()): string | null {
  let dir = resolve(startDir);
  while (true) {
    const candidate = join(dir, PROJECT_CONFIG_FILENAME);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function deepMergeConfig(base: Nu3Config, override: Partial<Nu3Config>): Nu3Config {
  const providers: Record<ProviderId, ProviderConfig> = { ...base.providers };
  if (override.providers) {
    for (const pid of ALL_PROVIDERS) {
      if (override.providers[pid]) {
        providers[pid] = { ...providers[pid], ...override.providers[pid] };
      }
    }
  }

  const roles: Record<string, RoleRouteConfig> = { ...base.roles };
  if (override.roles) {
    for (const [role, rcfg] of Object.entries(override.roles)) {
      roles[role] = { ...(roles[role] ?? {}), ...rcfg };
    }
  }

  const nodes: Record<string, NodeConfig> = { ...base.nodes };
  if (override.nodes) {
    for (const [nid, ncfg] of Object.entries(override.nodes)) {
      const prev = nodes[nid];
      nodes[nid] = prev
        ? {
            ...prev,
            ...ncfg,
            providers: { ...prev.providers, ...ncfg.providers },
            authPaths: { ...prev.authPaths, ...ncfg.authPaths },
            syncRoots: { ...prev.syncRoots, ...ncfg.syncRoots },
          }
        : ncfg;
    }
  }

  return {
    version: 1,
    usageLogPath: override.usageLogPath ?? base.usageLogPath,
    defaultNodeOrder: override.defaultNodeOrder ?? base.defaultNodeOrder,
    providers,
    roles,
    nodes,
  };
}

export interface LoadedConfigResult {
  config: Nu3Config;
  globalPath: string;
  projectPath: string | null;
  sources: string[];
}

export function loadConfig(opts: { cwd?: string; configPath?: string } = {}): LoadedConfigResult {
  let config = buildDefaultConfig();
  // Auto-merge discovered SSH nodes as baseline defaults before user/project overrides
  const discovered = discoverSshClusterNodes();
  if (Object.keys(discovered).length > 0) {
    config = deepMergeConfig(config, { nodes: discovered });
  }

  const sources: string[] = ["defaults"];
  const globalPath = opts.configPath
    ? resolve(opts.configPath)
    : process.env.NU3_CONFIG
      ? resolve(expandHome(process.env.NU3_CONFIG))
      : GLOBAL_CONFIG_PATH;

  if (existsSync(globalPath)) {
    const parsed = JSON.parse(readFileSync(globalPath, "utf8")) as Partial<Nu3Config>;
    config = deepMergeConfig(config, parsed);
    sources.push(globalPath);
  }

  const projectPath = opts.configPath ? null : findProjectConfigPath(opts.cwd ?? process.cwd());
  if (projectPath && resolve(projectPath) !== resolve(globalPath)) {
    const parsed = JSON.parse(readFileSync(projectPath, "utf8")) as Partial<Nu3Config>;
    config = deepMergeConfig(config, parsed);
    sources.push(projectPath);
  }

  // Env quick-disable override: NU3_DISABLE_PROVIDERS=agy,codex
  if (process.env.NU3_DISABLE_PROVIDERS) {
    for (const raw of process.env.NU3_DISABLE_PROVIDERS.split(",")) {
      const p = raw.trim() as ProviderId;
      if (ALL_PROVIDERS.includes(p)) {
        config.providers[p] = { ...config.providers[p], enabled: false };
      }
    }
  }

  return { config, globalPath, projectPath, sources };
}

export function saveConfig(config: Nu3Config, targetPath: string = GLOBAL_CONFIG_PATH): string {
  const resolved = resolve(expandHome(targetPath));
  mkdirSync(dirname(resolved), { recursive: true });
  const tmp = `${resolved}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", "utf8");
  renameSync(tmp, resolved);
  return resolved;
}

/**
 * Resolves the ordered list of enabled route targets for a named role (or explicit provider:model).
 */
export function resolveRoleTargets(
  config: Nu3Config,
  role: string,
  opts: { provider?: ProviderId; model?: string; effort?: RouteTarget["effort"]; profile?: string; account?: string; node?: string } = {},
): RouteTarget[] {
  if (opts.provider && opts.model) {
    return [
      {
        provider: opts.provider,
        model: opts.model,
        effort: opts.effort ?? config.providers[opts.provider]?.defaultEffort,
        profile: opts.profile ?? config.providers[opts.provider]?.defaultProfile,
        account: opts.account ?? config.providers[opts.provider]?.defaultAccount,
        node: opts.node,
      },
    ];
  }

  const route = config.roles[role];
  if (!route || !Array.isArray(route.targets) || route.targets.length === 0) {
    if (opts.provider) {
      const pcfg = config.providers[opts.provider];
      return [
        {
          provider: opts.provider,
          model: opts.model ?? pcfg?.defaultModel ?? "",
          effort: opts.effort ?? pcfg?.defaultEffort,
          profile: opts.profile ?? pcfg?.defaultProfile,
          account: opts.account ?? pcfg?.defaultAccount,
          node: opts.node,
        },
      ];
    }
    throw new Error(
      `Unknown role "${role}". Available roles: ${Object.keys(config.roles).join(", ")}`,
    );
  }

  const filtered = route.targets
    .filter((t) => {
      if (opts.provider && t.provider !== opts.provider) return false;
      if (!opts.provider && !config.providers[t.provider]?.enabled) return false;
      return true;
    })
    .map((t) => ({
      ...t,
      model: opts.model ?? t.model,
      effort: opts.effort ?? t.effort ?? config.providers[t.provider]?.defaultEffort,
      profile: opts.profile ?? t.profile ?? config.providers[t.provider]?.defaultProfile,
      account: opts.account ?? t.account ?? config.providers[t.provider]?.defaultAccount,
      node: opts.node ?? t.node,
    }));

  if (filtered.length === 0) {
    const disabledList = route.targets
      .map((t) => `${t.provider}(enabled=${config.providers[t.provider]?.enabled})`)
      .join(", ");
    throw new Error(
      `No enabled provider available for role "${role}" (targets: ${disabledList}). Enable a provider with \`nu3 provider enable <name>\` or update the route with \`nu3 route set ${role} <provider>:<model>\`.`,
    );
  }

  return filtered;
}

export function parseTargetSpec(spec: string): { provider: ProviderId; model: string } {
  const idx = spec.indexOf(":");
  if (idx <= 0 || idx === spec.length - 1) {
    throw new Error(`Invalid target spec "${spec}". Expected "<provider>:<model>", e.g. "claude:claude-opus-4-6" or "agy:gemini-4-neon-high".`);
  }
  const provider = spec.slice(0, idx).trim() as ProviderId;
  const model = spec.slice(idx + 1).trim();
  if (!ALL_PROVIDERS.includes(provider)) {
    throw new Error(`Unknown provider "${provider}". Must be one of: ${ALL_PROVIDERS.join(", ")}`);
  }
  return { provider, model };
}
