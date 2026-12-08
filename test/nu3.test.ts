import { describe, expect, test } from "bun:test";

import { buildDefaultConfig, parseTargetSpec, resolveRoleTargets } from "../src/config.ts";
import { selectBestNode } from "../src/distributor/index.ts";
import {
  detectCxVsCodexFromHelp,
  getProviderCapabilities,
  parseAgyUsageOutput,
  parseCxQuotaJson,
} from "../src/providers/capabilities.ts";
import { buildProviderInvocation } from "../src/providers/exec.ts";
import type { NodeObservation } from "../src/types.ts";

describe("nu3 provider capabilities (cx vs codex)", () => {
  test("recognizes cx (codex-plus) vs upstream codex capabilities", () => {
    const cxCaps = getProviderCapabilities("cx");
    const codexCaps = getProviderCapabilities("codex");
    expect(cxCaps.multiAccount).toBe(true);
    expect(cxCaps.customWireApi).toBe(true);
    expect(cxCaps.workflows).toBe(true);
    expect(codexCaps.multiAccount).toBe(false);
    expect(codexCaps.customWireApi).toBe(false);
    expect(codexCaps.workflows).toBe(false);
    expect(codexCaps.nativeImageFlag).toBe(true);
  });

  test("dynamically distinguishes cx vs codex from exec --help text", () => {
    const cxHelp = "Usage: codex++ exec [OPTIONS]\n  --account <NAME> Use an isolated named account\n  --cloud";
    const codexHelp = "Usage: codex exec [OPTIONS]\n  -c, --config <key=value>\n  -i, --image <FILE>";
    expect(detectCxVsCodexFromHelp(cxHelp).isCodexPlus).toBe(true);
    expect(detectCxVsCodexFromHelp(codexHelp).isCodexPlus).toBe(false);
  });
});

describe("nu3 quota parsers", () => {
  test("parses agy usage output for Gemini family", () => {
    const raw = `
Gemini Models\tWeekly Limit Remaining\t35%\t2026-12-12T22:28:29Z
Gemini Models\tFive Hour Limit Remaining\t100%\t2026-12-08T08:37:38Z
Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-13T01:29:52Z
Claude and GPT models\tFive Hour Limit Remaining\tdisabled
`;
    const gemini = parseAgyUsageOutput(raw, "winpc", "gemini");
    expect(gemini.available).toBe(true);
    expect(gemini.windows).toHaveLength(2);
    expect(gemini.windows[0].remainingPercent).toBe(35);
    expect(gemini.windows[1].remainingPercent).toBe(100);

    const claudeGpt = parseAgyUsageOutput(raw, "winpc", "claude_gpt");
    expect(claudeGpt.available).toBe(false);
  });

  test("parses cx-account-quota.json", () => {
    const raw = JSON.stringify({
      checked_at: 1796702206,
      quota: {
        email: "user@example.com",
        remaining_percent: 42,
        unlimited: false,
        resets_at: 1796887624,
        available: true,
      },
    });
    const q = parseCxQuotaJson(raw, "local");
    expect(q.available).toBe(true);
    expect(q.windows[0].remainingPercent).toBe(42);
  });
});

describe("nu3 role routing & provider disabling", () => {
  test("skips disabled providers cleanly and falls back to next enabled target", () => {
    const cfg = buildDefaultConfig();
    cfg.providers.agy.enabled = false;
    const targets = resolveRoleTargets(cfg, "core");
    expect(targets[0].provider).toBe("claude");
    expect(targets.some((t) => t.provider === "agy")).toBe(false);
  });

  test("parses provider:model target specs", () => {
    expect(parseTargetSpec("claude:claude-opus-4-6")).toEqual({
      provider: "claude",
      model: "claude-opus-4-6",
    });
    expect(() => parseTargetSpec("invalid")).toThrow();
  });
});

describe("nu3 provider invocation translator", () => {
  test("builds correct flags for agy, claude, cx, and codex", () => {
    const cfg = buildDefaultConfig();

    const agyInv = buildProviderInvocation(
      cfg,
      { provider: "agy", model: "gemini-4-neon-high", effort: "high" },
      { prompt: "Hello", images: ["/tmp/a.png"], resumeThreadId: "1234" },
    );
    expect(agyInv.args).toContain("--model");
    expect(agyInv.args).toContain("gemini-4-neon-high");
    expect(agyInv.args).toContain("--conversation");
    expect(agyInv.args[1]).toContain("ATTACHED IMAGES");

    const cxInv = buildProviderInvocation(
      cfg,
      { provider: "cx", model: "gpt-6.1-sol", effort: "low", account: "auto" },
      { prompt: "Hello", images: ["/tmp/a.png"] },
    );
    expect(cxInv.args).toContain("--account");
    expect(cxInv.args).toContain("auto");
    expect(cxInv.args).toContain("-i");
    expect(cxInv.args).toContain("/tmp/a.png");

    const codexInv = buildProviderInvocation(
      cfg,
      { provider: "codex", model: "gpt-6.1-sol", effort: "low", account: "auto" },
      { prompt: "Hello", images: ["/tmp/a.png"] },
    );
    expect(codexInv.args).not.toContain("--account");
    expect(codexInv.args).toContain("-i");
  });
});

describe("nu3 generic workload distributor node selection", () => {
  test("selects highest-priority healthy node matching capabilities and provider quota", () => {
    const cfg = buildDefaultConfig();
    cfg.nodes.winpc = {
      id: "winpc",
      enabled: true,
      protocol: "ssh+docker",
      sshHost: "winpc",
      container: "agyexp",
      priority: 100,
      maxSlots: 64,
      capabilities: ["heavy", "factory"],
      providers: { agy: "/opt/agy/agy" },
    };
    cfg.nodes.mlserver = {
      id: "mlserver",
      enabled: true,
      protocol: "ssh",
      sshHost: "mlserver",
      priority: 80,
      maxSlots: 32,
      capabilities: ["gpu", "heavy"],
      providers: { codex: "codex" },
    };

    const obs: NodeObservation[] = [
      {
        nodeId: "local",
        protocol: "local",
        enabled: true,
        reachable: true,
        latencyMs: 1,
        activeJobs: 0,
        maxSlots: 8,
        capabilities: ["local"],
        healthChecks: [],
        healthy: true,
        providers: {},
      },
      {
        nodeId: "winpc",
        protocol: "ssh+docker",
        enabled: true,
        reachable: true,
        latencyMs: 15,
        activeJobs: 4,
        maxSlots: 64,
        capabilities: ["heavy", "factory"],
        healthChecks: [],
        healthy: true,
        providers: {
          agy: {
            provider: "agy",
            nodeId: "winpc",
            enabled: true,
            installed: true,
            capabilities: getProviderCapabilities("agy"),
            auth: { provider: "agy", nodeId: "winpc", authenticated: true, files: [] },
            quota: {
              provider: "agy",
              nodeId: "winpc",
              available: true,
              windows: [],
              reason: "OK",
              checkedAt: new Date().toISOString(),
            },
            activeProcesses: 4,
          },
        },
      },
      {
        nodeId: "mlserver",
        protocol: "ssh",
        enabled: true,
        reachable: true,
        latencyMs: 12,
        activeJobs: 0,
        maxSlots: 32,
        capabilities: ["gpu", "heavy"],
        healthChecks: [],
        healthy: true,
        providers: {},
      },
    ];

    const factoryPick = selectBestNode(obs, cfg, {
      requiredProvider: "agy",
      requiredCapabilities: ["factory"],
    });
    expect(factoryPick?.node.id).toBe("winpc");

    const gpuPick = selectBestNode(obs, cfg, { requiredCapabilities: ["gpu"] });
    expect(gpuPick?.node.id).toBe("mlserver");
  });
});
