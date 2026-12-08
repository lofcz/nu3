import type { ProviderCapabilities, ProviderId, ProviderQuotaStatus, QuotaWindowInfo } from "../types.ts";

/**
 * Canonical capability matrix across the four supported agent CLIs.
 * Explicitly distinguishes `cx` (codex-plus fork) from upstream `codex`.
 */
export const PROVIDER_CAPABILITIES: Record<ProviderId, ProviderCapabilities> = {
  claude: {
    multiAccount: false,
    customWireApi: false,
    profiles: false,
    nativeImageFlag: false,
    jsonSchema: true,
    sessionResume: true,
    effortControl: true,
    quotaInspect: true,
    workflows: false,
    remoteServer: true,
  },
  agy: {
    multiAccount: false,
    customWireApi: false,
    profiles: false,
    nativeImageFlag: false,
    jsonSchema: true,
    sessionResume: true,
    effortControl: true,
    quotaInspect: true,
    workflows: false,
    remoteServer: true,
  },
  cx: {
    multiAccount: true, // --account <name|default|auto> + ~/.codex/cx-accounts/
    customWireApi: true, // wire_api = "chat" | "anthropic" | "responses", extra_body, env_key_auth
    profiles: true, // -p/--profile from ~/.codex/config.toml
    nativeImageFlag: true, // -i/--image
    jsonSchema: true, // --output-schema
    sessionResume: true, // exec resume <id>
    effortControl: true, // -c model_reasoning_effort=...
    quotaInspect: true, // ~/.codex/cx-account-quota.json
    workflows: true, // /workflows dynamic multi-agent JS orchestration
    remoteServer: true, // --remote <addr> & --cloud
  },
  codex: {
    multiAccount: false, // upstream codex has single ~/.codex/auth.json
    customWireApi: false, // upstream OpenAI wire protocol
    profiles: true, // -p/--profile
    nativeImageFlag: true, // -i/--image
    jsonSchema: true, // --output-schema
    sessionResume: true, // exec resume <id>
    effortControl: true, // -c model_reasoning_effort=...
    quotaInspect: false,
    workflows: false,
    remoteServer: false,
  },
};

export function getProviderCapabilities(provider: ProviderId): ProviderCapabilities {
  return { ...PROVIDER_CAPABILITIES[provider] };
}

/**
 * Parses `agy usage` output across both TTY table formatting and tab-separated Docker output.
 */
export function parseAgyUsageOutput(
  raw: string,
  nodeId: string,
  family: "gemini" | "claude_gpt" = "gemini",
): ProviderQuotaStatus {
  const checkedAt = new Date().toISOString();
  const clean = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").replace(/\r/g, "\n");
  const windows: QuotaWindowInfo[] = [];

  for (const line of clean.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(
      /^(Gemini Models|Claude and GPT models)\s+(Weekly Limit Remaining|Five Hour Limit Remaining)\s+(\d+%|disabled)(?:\s+(.*))?$/i,
    );
    if (!match) continue;
    const group = match[1].toLowerCase().includes("gemini") ? "gemini" : "claude_gpt";
    if (group !== family) continue;
    const label = match[2].toLowerCase().includes("weekly") ? "weekly" : "5h";
    const val = match[3].toLowerCase();
    const disabled = val === "disabled";
    const pct = disabled ? 0 : Number(val.replace("%", ""));
    windows.push({
      label,
      remainingPercent: Number.isFinite(pct) ? pct : null,
      disabled,
      resetsAt: (match[4] ?? "").trim() || undefined,
      raw: trimmed,
    });
  }

  if (windows.length === 0) {
    return {
      provider: "agy",
      nodeId,
      available: false,
      windows,
      reason: `Unable to parse agy usage output`,
      checkedAt,
    };
  }

  const blocked = windows.filter(
    (w) => w.disabled || (w.remainingPercent !== null && w.remainingPercent <= 0),
  );
  const summary = windows
    .map((w) => `${w.label} ${w.disabled ? "disabled" : `${w.remainingPercent}%`}`)
    .join(", ");

  return {
    provider: "agy",
    nodeId,
    available: blocked.length === 0,
    windows,
    reason: blocked.length === 0 ? `OK (${summary})` : `Exhausted (${summary})`,
    checkedAt,
  };
}

/**
 * Parses ~/.codex/cx-account-quota.json emitted by cx (codex-plus).
 */
export function parseCxQuotaJson(raw: string, nodeId: string): ProviderQuotaStatus {
  const checkedAt = new Date().toISOString();
  try {
    const parsed = JSON.parse(raw) as {
      checked_at?: number;
      quota?: {
        email?: string;
        remaining_percent?: number;
        unlimited?: boolean;
        resets_at?: number;
        available?: boolean;
      };
    };
    const q = parsed.quota;
    if (!q) {
      return {
        provider: "cx",
        nodeId,
        available: true,
        windows: [],
        reason: "No quota block in cx-account-quota.json",
        checkedAt,
      };
    }
    const pct = typeof q.remaining_percent === "number" ? q.remaining_percent : null;
    const resetsAt =
      typeof q.resets_at === "number" ? new Date(q.resets_at * 1000).toISOString() : undefined;
    const available = Boolean(q.unlimited || q.available || (pct !== null && pct > 0));
    return {
      provider: "cx",
      nodeId,
      available,
      windows: [
        {
          label: q.email ? `account(${q.email})` : "account",
          remainingPercent: q.unlimited ? 100 : pct,
          disabled: !available,
          resetsAt,
        },
      ],
      reason: q.unlimited
        ? "Unlimited"
        : available
          ? `OK (${pct}% remaining)`
          : `Exhausted (${pct ?? 0}%, resets ${resetsAt ?? "?"})`,
      checkedAt,
    };
  } catch {
    return {
      provider: "cx",
      nodeId,
      available: true,
      windows: [],
      reason: "Could not parse cx-account-quota.json",
      checkedAt,
    };
  }
}

/**
 * Inspects provider capabilities dynamically (e.g., verifies cx truly supports `--account`
 * vs upstream `codex`, even if invoked through an alias).
 */
export function detectCxVsCodexFromHelp(helpText: string): {
  isCodexPlus: boolean;
  capabilities: ProviderCapabilities;
} {
  const isCodexPlus =
    /codex\+\+/i.test(helpText) ||
    /--account\s+<NAME>/i.test(helpText) ||
    /--cloud\b/.test(helpText);
  return {
    isCodexPlus,
    capabilities: getProviderCapabilities(isCodexPlus ? "cx" : "codex"),
  };
}
