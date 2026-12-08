import { observeAllProvidersOnNode } from "../providers/observe.ts";
import {
  ALL_PROVIDERS,
  type NodeConfig,
  type NodeHealthCheck,
  type NodeHealthResult,
  type NodeObservation,
  type Nu3Config,
  type ProviderId,
} from "../types.ts";
import { runOnNode, shellQuote } from "./transport.ts";

async function runHealthCheck(
  node: NodeConfig,
  check: NodeHealthCheck,
): Promise<NodeHealthResult> {
  const required = Boolean(check.required);
  const timeoutMs = check.timeoutMs ?? 5000;

  if (check.type === "docker_running") {
    if (node.protocol !== "ssh+docker" || !node.container) {
      return { name: check.name, ok: true, required, detail: "not applicable" };
    }
    const res = await runOnNode(
      node,
      `docker inspect -f '{{.State.Running}}' ${shellQuote(node.container)}`,
      { hostOnly: true, timeoutMs },
    );
    const running = res.status === 0 && res.stdout.trim() === "true";
    return {
      name: check.name,
      ok: running,
      required,
      detail: running ? `container ${node.container} running` : `container stopped (${res.stderr || res.stdout.trim()})`,
    };
  }

  if (check.type === "http" && check.url) {
    const allowed = check.expectStatus ?? [200];
    const sec = Math.max(1, Math.ceil(timeoutMs / 1000));
    const res = await runOnNode(
      node,
      `curl -sS -m ${sec} -o /dev/null -w '%{http_code}' ${shellQuote(check.url)}`,
      { timeoutMs: timeoutMs + 3000 },
    );
    const code = Number(res.stdout.trim());
    const ok = Number.isFinite(code) && allowed.includes(code);
    return {
      name: check.name,
      ok,
      required,
      detail: `HTTP ${res.stdout.trim() || "000"} (expected ${allowed.join("/")})`,
    };
  }

  if (check.type === "command" && check.command) {
    const res = await runOnNode(node, check.command, { timeoutMs });
    return {
      name: check.name,
      ok: res.status === 0,
      required,
      detail: res.status === 0 ? "OK" : `exit ${res.status}: ${res.stderr.slice(0, 120)}`,
    };
  }

  return { name: check.name, ok: false, required, detail: "invalid healthCheck definition" };
}

export async function probeNode(
  config: Nu3Config,
  node: NodeConfig,
  opts: { includeQuota?: boolean; autoStart?: boolean } = {},
): Promise<NodeObservation> {
  const started = Date.now();
  if (!node.enabled) {
    return {
      nodeId: node.id,
      protocol: node.protocol,
      enabled: false,
      reachable: false,
      latencyMs: 0,
      activeJobs: 0,
      maxSlots: node.maxSlots,
      capabilities: node.capabilities,
      healthChecks: [],
      healthy: false,
      providers: {},
      error: "disabled in config",
    };
  }

  // 1. Connectivity + host metadata check
  const hostProbeCmd = [
    `echo "HOST:$(hostname 2>/dev/null || echo unknown)"`,
    `echo "LOAD:$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null || uptime | sed 's/.*load average: //')"`,
    `if command -v nvidia-smi >/dev/null 2>&1; then nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>/dev/null | sed 's/^/GPU:/'; fi`,
  ].join("; ");

  const hostRes = await runOnNode(node, hostProbeCmd, {
    hostOnly: true,
    timeoutMs: 12_000,
    connectTimeoutSec: 5,
  });
  const latencyMs = Date.now() - started;

  if (hostRes.status !== 0) {
    return {
      nodeId: node.id,
      protocol: node.protocol,
      enabled: true,
      reachable: false,
      latencyMs,
      activeJobs: 0,
      maxSlots: node.maxSlots,
      capabilities: node.capabilities,
      healthChecks: [],
      healthy: false,
      providers: {},
      error: hostRes.stderr || `connect exit ${hostRes.status}`,
    };
  }

  let hostname: string | undefined;
  let loadAvg: string | undefined;
  const gpus: string[] = [];
  for (const line of hostRes.stdout.split(/\r?\n/)) {
    if (line.startsWith("HOST:")) hostname = line.slice(5).trim();
    else if (line.startsWith("LOAD:")) loadAvg = line.slice(5).trim();
    else if (line.startsWith("GPU:")) {
      const g = line.slice(4).trim();
      if (g) gpus.push(g);
    }
  }

  // 2. For ssh+docker, ensure container is running if autoStartContainer is enabled
  if (node.protocol === "ssh+docker" && node.container) {
    const inspectRes = await runOnNode(
      node,
      `docker inspect -f '{{.State.Running}}' ${shellQuote(node.container)}`,
      { hostOnly: true, timeoutMs: 8_000 },
    );
    if (inspectRes.stdout.trim() !== "true" && opts.autoStart !== false && node.autoStartContainer !== false) {
      await runOnNode(node, `docker start ${shellQuote(node.container)}`, {
        hostOnly: true,
        timeoutMs: 15_000,
      });
    }
  }

  // 3. Run healthChecks + observe configured providers in parallel
  const configuredProviders = ALL_PROVIDERS.filter((p) => Boolean(node.providers[p]));
  const providersToObserve = configuredProviders.length > 0 ? configuredProviders : [...ALL_PROVIDERS];

  const [healthChecks, providers] = await Promise.all([
    Promise.all((node.healthChecks ?? []).map((chk) => runHealthCheck(node, chk))),
    observeAllProvidersOnNode(config, node, {
      includeQuota: opts.includeQuota ?? true,
      providers: providersToObserve,
    }),
  ]);

  const activeJobs = Object.values(providers).reduce(
    (sum, p) => sum + (p?.activeProcesses ?? 0),
    0,
  );
  const healthy = healthChecks.every((h) => !h.required || h.ok);

  return {
    nodeId: node.id,
    protocol: node.protocol,
    enabled: true,
    reachable: true,
    latencyMs,
    hostname,
    loadAvg,
    gpus: gpus.length > 0 ? gpus : undefined,
    activeJobs,
    maxSlots: node.maxSlots,
    capabilities: node.capabilities,
    healthChecks,
    healthy,
    providers,
  };
}

export async function probeCluster(
  config: Nu3Config,
  opts: { nodes?: string[]; includeQuota?: boolean; autoStart?: boolean } = {},
): Promise<NodeObservation[]> {
  const ids = opts.nodes ?? Object.keys(config.nodes);
  const targets = ids
    .map((id) => config.nodes[id])
    .filter((n): n is NodeConfig => Boolean(n));
  return await Promise.all(targets.map((node) => probeNode(config, node, opts)));
}
