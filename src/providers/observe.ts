import { runOnNode, shellQuote } from "../nodes/transport.ts";
import {
  ALL_PROVIDERS,
  type NodeConfig,
  type Nu3Config,
  type ProviderAuthStatus,
  type ProviderId,
  type ProviderObservation,
  type ProviderQuotaStatus,
} from "../types.ts";
import {
  detectCxVsCodexFromHelp,
  getProviderCapabilities,
  parseAgyUsageOutput,
  parseCxQuotaJson,
} from "./capabilities.ts";

/**
 * Remote/local read-only python inspector script that NEVER prints raw secret token strings —
 * only safe metadata (existence, file size, mtime, subscription tier, email/account_id, expiry,
 * cx-accounts profile names, config.toml profile names).
 */
const AUTH_INSPECT_PY = `
import json, os, re, sys
from datetime import datetime, timezone

provider = sys.argv[1]
paths = [os.path.expanduser(p) for p in sys.argv[2:] if p]

def stat_file(p):
    if not os.path.exists(p):
        return {"path": p, "exists": False}
    st = os.stat(p)
    return {
        "path": p,
        "exists": True,
        "sizeBytes": st.st_size,
        "mtime": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(),
    }

out = {
    "authenticated": False,
    "files": [stat_file(p) for p in paths],
}

def read_json(p):
    try:
        return json.load(open(p, "r", encoding="utf-8"))
    except Exception:
        return None

if provider == "claude":
    cred = next((p for p in paths if p.endswith(".credentials.json") and os.path.isfile(p)), None)
    if cred:
        d = read_json(cred) or {}
        oa = d.get("claudeAiOauth") or {}
        if oa.get("accessToken") or oa.get("refreshToken"):
            out["authenticated"] = True
            out["method"] = "oauth"
            out["subscription"] = oa.get("subscriptionType")
            out["tier"] = oa.get("rateLimitTier")
            out["account"] = oa.get("accountUuid")
            exp = oa.get("expiresAt")
            if isinstance(exp, (int, float)):
                exp_iso = datetime.fromtimestamp(exp / 1000.0, tz=timezone.utc).isoformat()
                out["expiresAt"] = exp_iso
                out["expired"] = exp < datetime.now(tz=timezone.utc).timestamp() * 1000.0
    if not out["authenticated"] and os.environ.get("ANTHROPIC_API_KEY"):
        out["authenticated"] = True
        out["method"] = "env:ANTHROPIC_API_KEY"

elif provider == "agy":
    tok = next((p for p in paths if "antigravity-oauth-token" in p and os.path.isfile(p) and os.path.getsize(p) > 0), None)
    if tok:
        out["authenticated"] = True
        out["method"] = "oauth-token-file"
    else:
        # Desktop agy may store oauth in OS keyring; presence of installation_id/settings indicates initialized
        cli_dir = os.path.expanduser("~/.gemini/antigravity-cli")
        if os.path.isdir(cli_dir) and (os.path.isfile(os.path.join(cli_dir, "installation_id")) or os.path.isfile(os.path.join(cli_dir, "settings.json"))):
            out["authenticated"] = True
            out["method"] = "keyring-or-session"

elif provider in ("cx", "codex"):
    auth_f = next((p for p in paths if p.endswith("auth.json") and os.path.isfile(p)), None)
    if auth_f:
        d = read_json(auth_f) or {}
        toks = d.get("tokens") or {}
        if toks.get("access_token") or toks.get("refresh_token") or d.get("OPENAI_API_KEY"):
            out["authenticated"] = True
            out["method"] = d.get("auth_mode") or ("api_key" if d.get("OPENAI_API_KEY") else "oauth")
            out["account"] = toks.get("account_id")
            if d.get("last_refresh"):
                out["note"] = f"last_refresh={d.get('last_refresh')}"
    if not out["authenticated"] and os.environ.get("OPENAI_API_KEY"):
        out["authenticated"] = True
        out["method"] = "env:OPENAI_API_KEY"

    # Discover cx named accounts & config.toml profiles
    acc_dir = next((p for p in paths if p.endswith("cx-accounts") and os.path.isdir(p)), None)
    if acc_dir:
        accs = sorted([n.replace("profile-", "") for n in os.listdir(acc_dir) if n.startswith("profile-") and os.path.isdir(os.path.join(acc_dir, n))])
        out["accounts"] = accs
        sel_p = os.path.join(acc_dir, "selection")
        if os.path.isfile(sel_p):
            out["activeAccount"] = open(sel_p).read().strip()
        if accs and not out["authenticated"]:
            out["authenticated"] = True
            out["method"] = "cx-accounts"

    cfg_f = next((p for p in paths if p.endswith("config.toml") and os.path.isfile(p)), None)
    if cfg_f:
        raw_cfg = open(cfg_f, "r", encoding="utf-8", errors="ignore").read()
        profiles = re.findall(r'^\\[profiles\\.([^\\]]+)\\]', raw_cfg, flags=re.M)
        wire_provs = re.findall(r'^\\[model_providers\\.([^\\]]+)\\]', raw_cfg, flags=re.M)
        if profiles:
            out["profiles"] = sorted(set(profiles))
        if wire_provs:
            prev = out.get("note") or ""
            out["note"] = (prev + " " if prev else "") + "wire_providers=" + ",".join(sorted(set(wire_provs)))

print(json.dumps(out))
`;

export function resolveProviderBinaryOnNode(
  config: Nu3Config,
  node: NodeConfig,
  provider: ProviderId,
): string {
  const nodeSpec = node.providers[provider];
  if (typeof nodeSpec === "string" && nodeSpec.trim()) return nodeSpec.trim();
  const globalBin = config.providers[provider]?.bin;
  if (globalBin && globalBin.trim()) return globalBin.trim();
  return provider;
}

export function getAuthInspectPaths(node: NodeConfig, provider: ProviderId): string[] {
  const loc = node.authPaths?.[provider];
  if (loc) {
    return [loc.hostPath, ...(loc.extraPaths ?? [])];
  }
  switch (provider) {
    case "claude":
      return ["~/.claude/.credentials.json"];
    case "agy":
      return ["~/.gemini/antigravity-cli/antigravity-oauth-token"];
    case "cx":
      return [
        "~/.codex/auth.json",
        "~/.codex/cx-accounts",
        "~/.codex/cx-account-quota.json",
        "~/.codex/config.toml",
      ];
    case "codex":
      return ["~/.codex/auth.json", "~/.codex/config.toml"];
  }
}

export async function inspectProviderAuthOnNode(
  node: NodeConfig,
  provider: ProviderId,
): Promise<ProviderAuthStatus> {
  const paths = getAuthInspectPaths(node, provider);
  const args = [provider, ...paths].map(shellQuote).join(" ");
  // Always inspect host-side paths for ssh+docker (where authPaths.hostPath lives!)
  const res = await runOnNode(node, `python3 - ${args}`, {
    hostOnly: node.protocol === "ssh+docker",
    input: AUTH_INSPECT_PY,
    timeoutMs: 10_000,
  });

  if (res.status !== 0 || !res.stdout.trim()) {
    return {
      provider,
      nodeId: node.id,
      authenticated: false,
      files: paths.map((p) => ({ path: p, exists: false })),
      note: res.stderr.trim() || `probe exit ${res.status}`,
    };
  }
  try {
    const parsed = JSON.parse(res.stdout.trim()) as Omit<ProviderAuthStatus, "provider" | "nodeId">;
    return { provider, nodeId: node.id, ...parsed };
  } catch {
    return {
      provider,
      nodeId: node.id,
      authenticated: false,
      files: paths.map((p) => ({ path: p, exists: false })),
      note: "Failed to parse auth probe output",
    };
  }
}

export async function observeProviderOnNode(
  config: Nu3Config,
  node: NodeConfig,
  provider: ProviderId,
  opts: { includeQuota?: boolean } = {},
): Promise<ProviderObservation> {
  const enabled = Boolean(config.providers[provider]?.enabled);
  const bin = resolveProviderBinaryOnNode(config, node, provider);

  // 1. Check binary + version + active processes in one fast shell call
  const probeCmd = [
    `BIN_PATH=$(command -v ${shellQuote(bin)} 2>/dev/null || ([ -x ${shellQuote(bin)} ] && echo ${shellQuote(bin)}) || true)`,
    `echo "BIN:$BIN_PATH"`,
    `if [ -n "$BIN_PATH" ]; then VER=$("$BIN_PATH" --version 2>&1 | head -n 1); echo "VER:$VER"; fi`,
    `if [ -n "$BIN_PATH" ] && [ "${provider}" = "cx" -o "${provider}" = "codex" ]; then HELP=$("$BIN_PATH" exec --help 2>&1 | head -n 25); echo "HELP_START"; echo "$HELP"; echo "HELP_END"; fi`,
    `PROCS=$(ps aux 2>/dev/null | grep -E "(^|/)${provider}( |$)" | grep -v grep | grep -v "nu3" | wc -l || echo 0)`,
    `echo "PROCS:$PROCS"`,
  ].join("; ");

  const [probeRes, auth] = await Promise.all([
    runOnNode(node, probeCmd, { timeoutMs: 12_000 }),
    inspectProviderAuthOnNode(node, provider),
  ]);

  let binaryPath: string | undefined;
  let version: string | undefined;
  let activeProcesses = 0;
  let helpLines: string[] = [];
  let inHelp = false;

  for (const line of probeRes.stdout.split(/\r?\n/)) {
    if (line === "HELP_START") {
      inHelp = true;
      continue;
    }
    if (line === "HELP_END") {
      inHelp = false;
      continue;
    }
    if (inHelp) {
      helpLines.push(line);
      continue;
    }
    if (line.startsWith("BIN:")) {
      const v = line.slice(4).trim();
      if (v) binaryPath = v;
    } else if (line.startsWith("VER:")) {
      const v = line.slice(4).trim();
      if (v) version = v;
    } else if (line.startsWith("PROCS:")) {
      const n = Number(line.slice(6).trim());
      if (Number.isFinite(n)) activeProcesses = n;
    }
  }

  let capabilities = getProviderCapabilities(provider);
  if ((provider === "cx" || provider === "codex") && helpLines.length > 0) {
    capabilities = detectCxVsCodexFromHelp(helpLines.join("\n")).capabilities;
  }

  // 2. Live quota check if requested & installed
  let quota: ProviderQuotaStatus | undefined;
  if (opts.includeQuota !== false && binaryPath) {
    if (provider === "agy") {
      const uRes = await runOnNode(node, `${shellQuote(binaryPath)} usage`, { timeoutMs: 20_000 });
      if (uRes.status === 0 || uRes.stdout.includes("Limit Remaining")) {
        quota = parseAgyUsageOutput(`${uRes.stdout}\n${uRes.stderr}`, node.id, "gemini");
      }
    } else if (provider === "cx") {
      const quotaPath =
        node.authPaths?.cx?.extraPaths?.find((p) => p.includes("cx-account-quota.json")) ??
        "~/.codex/cx-account-quota.json";
      const qRes = await runOnNode(node, `cat ${quotaPath} 2>/dev/null || true`, {
        hostOnly: node.protocol === "ssh+docker",
        timeoutMs: 8_000,
      });
      if (qRes.stdout.trim().startsWith("{")) {
        quota = parseCxQuotaJson(qRes.stdout.trim(), node.id);
      }
    } else if (provider === "claude" && auth.authenticated) {
      quota = {
        provider: "claude",
        nodeId: node.id,
        available: !auth.expired,
        windows: [
          {
            label: auth.tier || auth.subscription || "oauth",
            remainingPercent: auth.expired ? 0 : null,
            disabled: Boolean(auth.expired),
            resetsAt: auth.expiresAt,
          },
        ],
        reason: auth.expired
          ? `OAuth token expired (${auth.expiresAt})`
          : `Active (${auth.subscription ?? "oauth"}${auth.tier ? ` / ${auth.tier}` : ""})`,
        checkedAt: new Date().toISOString(),
      };
    }
  }

  return {
    provider,
    nodeId: node.id,
    enabled,
    installed: Boolean(binaryPath),
    binaryPath,
    version,
    capabilities,
    auth,
    quota,
    activeProcesses,
  };
}

export async function observeAllProvidersOnNode(
  config: Nu3Config,
  node: NodeConfig,
  opts: { includeQuota?: boolean; providers?: ProviderId[] } = {},
): Promise<Partial<Record<ProviderId, ProviderObservation>>> {
  const list = opts.providers ?? [...ALL_PROVIDERS];
  const entries = await Promise.all(
    list.map(async (p) => [p, await observeProviderOnNode(config, node, p, opts)] as const),
  );
  return Object.fromEntries(entries);
}
