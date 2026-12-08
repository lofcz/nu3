import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { probeCluster } from "../nodes/probe.ts";
import {
  killRemotePattern,
  rsyncPull,
  rsyncPush,
  runOnNode,
  shellQuote,
} from "../nodes/transport.ts";
import { execAgent } from "../providers/exec.ts";
import type {
  NodeConfig,
  NodeObservation,
  Nu3Config,
  ProviderId,
  WorkloadJob,
  WorkloadResult,
} from "../types.ts";

export interface NodeSelectionCriteria {
  explicitNode?: string;
  requiredProvider?: ProviderId;
  requiredCapabilities?: string[];
  requireQuota?: boolean;
}

export function selectBestNode(
  observations: NodeObservation[],
  config: Nu3Config,
  criteria: NodeSelectionCriteria = {},
): { node: NodeConfig; observation: NodeObservation; reason: string } | null {
  const candidates = observations.filter((obs) => {
    if (!obs.enabled || !obs.reachable || !obs.healthy) return false;
    if (criteria.explicitNode && obs.nodeId !== criteria.explicitNode) return false;

    if (criteria.requiredCapabilities?.length) {
      const capSet = new Set(obs.capabilities.map((c) => c.toLowerCase()));
      for (const reqCap of criteria.requiredCapabilities) {
        if (!capSet.has(reqCap.toLowerCase())) return false;
      }
    }

    if (criteria.requiredProvider) {
      const pObs = obs.providers[criteria.requiredProvider];
      if (!pObs || !pObs.installed) return false;
      if (criteria.requireQuota !== false && pObs.quota && !pObs.quota.available) {
        return false;
      }
    }

    return true;
  });

  if (candidates.length === 0) return null;

  const orderIdx = (id: string) => {
    const idx = config.defaultNodeOrder?.indexOf(id) ?? -1;
    return idx >= 0 ? idx : 999;
  };

  candidates.sort((a, b) => {
    const na = config.nodes[a.nodeId];
    const nb = config.nodes[b.nodeId];
    // 1. Prefer node with available slots
    const freeA = a.maxSlots - a.activeJobs > 0 ? 1 : 0;
    const freeB = b.maxSlots - b.activeJobs > 0 ? 1 : 0;
    if (freeB !== freeA) return freeB - freeA;
    // 2. Higher priority wins
    if ((nb?.priority ?? 0) !== (na?.priority ?? 0)) {
      return (nb?.priority ?? 0) - (na?.priority ?? 0);
    }
    // 3. Configured defaultNodeOrder
    if (orderIdx(a.nodeId) !== orderIdx(b.nodeId)) {
      return orderIdx(a.nodeId) - orderIdx(b.nodeId);
    }
    // 4. Lower load / latency
    return a.latencyMs - b.latencyMs;
  });

  const winner = candidates[0];
  const node = config.nodes[winner.nodeId];
  return {
    node,
    observation: winner,
    reason: `selected ${winner.nodeId} (protocol=${winner.protocol}, priority=${node.priority}, slots=${winner.activeJobs}/${winner.maxSlots}, latency=${winner.latencyMs}ms)`,
  };
}

export interface DispatchOptions {
  observations?: NodeObservation[];
  onLog?: (msg: string) => void;
}

/**
 * Dispatches a single workload job onto the best eligible cluster node (or explicit job.node),
 * handling optional workspace rsync push, periodic live pull, remote kill on timeout, and final pull.
 */
export async function dispatchWorkload(
  config: Nu3Config,
  job: WorkloadJob,
  opts: DispatchOptions = {},
): Promise<WorkloadResult> {
  const started = Date.now();
  const observations =
    opts.observations ??
    (await probeCluster(config, {
      nodes: job.node ? [job.node] : undefined,
      includeQuota: Boolean(job.requiredProvider),
    }));

  const pick = selectBestNode(observations, config, {
    explicitNode: job.node,
    requiredProvider: job.requiredProvider ?? job.exec?.provider,
    requiredCapabilities: job.requiredCapabilities,
  });

  if (!pick) {
    const summary = observations
      .map((o) => `${o.nodeId}(reachable=${o.reachable},healthy=${o.healthy}${o.error ? `,err=${o.error}` : ""})`)
      .join("; ");
    return {
      id: job.id,
      nodeId: job.node ?? "none",
      ok: false,
      exitCode: 1,
      timedOut: false,
      durationSec: (Date.now() - started) / 1000,
      stdoutTail: "",
      stderrTail: "",
      error: `No eligible node found for job "${job.id}". Probed: ${summary}`,
    };
  }

  const { node } = pick;
  opts.onLog?.(`[dispatch:${job.id}] ${pick.reason}`);

  // Resolve optional workspace sync
  const syncRule = job.syncRoot ? node.syncRoots?.[job.syncRoot] : undefined;
  const localSyncDir =
    syncRule && job.syncSubpath
      ? `${join(syncRule.localRoot, job.syncSubpath).replace(/\/+$/, "")}/`
      : syncRule
        ? `${syncRule.localRoot.replace(/\/+$/, "")}/`
        : null;
  const remoteHostSyncDir =
    syncRule && job.syncSubpath
      ? `${join(syncRule.remoteHostRoot, job.syncSubpath).replace(/\/+$/, "")}/`
      : syncRule
        ? `${syncRule.remoteHostRoot.replace(/\/+$/, "")}/`
        : null;

  if (localSyncDir && remoteHostSyncDir && node.protocol !== "local") {
    await runOnNode(node, `mkdir -p ${shellQuote(remoteHostSyncDir)}`, {
      hostOnly: true,
      timeoutMs: 15_000,
    });
    const push = await rsyncPush(node, localSyncDir, remoteHostSyncDir, {
      delete: true,
      excludes: syncRule?.excludes,
    });
    if (push.status !== 0) {
      return {
        id: job.id,
        nodeId: node.id,
        ok: false,
        exitCode: push.status ?? 1,
        timedOut: push.timedOut,
        durationSec: (Date.now() - started) / 1000,
        stdoutTail: "",
        stderrTail: push.stderr.slice(-500),
        error: `Workspace push failed: ${push.stderr}`,
      };
    }
  }

  // Periodic pull timer for live mirroring back to local
  let pullTimer: ReturnType<typeof setInterval> | null = null;
  const pullState: { inFlight: Promise<unknown> | null } = { inFlight: null };
  if (
    localSyncDir &&
    remoteHostSyncDir &&
    node.protocol !== "local" &&
    (job.syncPullIntervalSec ?? 0) > 0
  ) {
    pullTimer = setInterval(() => {
      if (pullState.inFlight) return;
      mkdirSync(localSyncDir, { recursive: true });
      pullState.inFlight = rsyncPull(node, remoteHostSyncDir, localSyncDir, {
        excludes: syncRule?.excludes,
      }).finally(() => {
        pullState.inFlight = null;
      });
    }, (job.syncPullIntervalSec ?? 15) * 1000);
    pullTimer.unref?.();
  }

  let exitCode = 1;
  let timedOut = false;
  let stdoutTail = "";
  let stderrTail = "";
  let error: string | undefined;

  try {
    if (job.exec && node.protocol === "local") {
      const execRes = await execAgent({ ...job.exec, node: node.id }, config);
      exitCode = execRes.exitCode;
      timedOut = Boolean(execRes.timedOut);
      stdoutTail = execRes.text.slice(-800);
      error = execRes.error;
    } else if (job.command) {
      const res = await runOnNode(node, job.command, {
        env: job.env,
        timeoutMs: job.timeoutMs ?? 90 * 60_000,
      });
      exitCode = res.status ?? 1;
      timedOut = res.timedOut;
      stdoutTail = res.stdout.slice(-800);
      stderrTail = res.stderr.slice(-800);
      if (timedOut && job.killPattern) {
        await killRemotePattern(node, job.killPattern);
      }
      if (exitCode !== 0) {
        error = timedOut ? `Timed out after ${Math.round((job.timeoutMs ?? 0) / 1000)}s` : `exit ${exitCode}`;
      }
    } else {
      error = "WorkloadJob must specify either `command` or local `exec`.";
    }
  } finally {
    if (pullTimer) clearInterval(pullTimer);
    if (pullState.inFlight) await pullState.inFlight.catch(() => {});

    if (localSyncDir && remoteHostSyncDir && node.protocol !== "local") {
      mkdirSync(localSyncDir, { recursive: true });
      await rsyncPull(node, remoteHostSyncDir, localSyncDir, {
        excludes: syncRule?.excludes,
      }).catch(() => {});
    }
  }

  return {
    id: job.id,
    nodeId: node.id,
    ok: exitCode === 0 && !timedOut,
    exitCode,
    timedOut,
    durationSec: (Date.now() - started) / 1000,
    stdoutTail,
    stderrTail,
    error,
  };
}

export interface PoolRunOptions {
  /** Optional global concurrency cap across all nodes. */
  concurrency?: number;
  /** Restrict pool to specific node IDs. */
  nodes?: string[];
  onProgress?: (event: {
    jobId: string;
    nodeId: string;
    phase: "start" | "done" | "failed";
    completed: number;
    total: number;
    succeeded: number;
    failed: number;
    result?: WorkloadResult;
  }) => void;
}

/**
 * Runs a continuous slot-refilling pool of WorkloadJobs distributed across all eligible
 * cluster nodes, respecting each node's `maxSlots`, capabilities, and priority.
 */
export async function runWorkloadPool(
  config: Nu3Config,
  jobs: WorkloadJob[],
  opts: PoolRunOptions = {},
): Promise<WorkloadResult[]> {
  if (jobs.length === 0) return [];

  const observations = await probeCluster(config, {
    nodes: opts.nodes,
    includeQuota: true,
  });

  const healthyNodes = observations.filter((o) => o.enabled && o.reachable && o.healthy);
  if (healthyNodes.length === 0) {
    throw new Error("No healthy reachable cluster nodes available for workload pool.");
  }

  const slotUsage = new Map<string, number>();
  for (const n of healthyNodes) slotUsage.set(n.nodeId, 0);

  const totalCapacity = healthyNodes.reduce((sum, n) => sum + n.maxSlots, 0);
  const maxParallel = Math.max(1, Math.min(opts.concurrency ?? totalCapacity, totalCapacity, jobs.length));

  const queue = [...jobs];
  const results: WorkloadResult[] = [];
  let completed = 0;
  let succeeded = 0;
  let failed = 0;

  const acquireNodeForJob = (job: WorkloadJob): NodeObservation | null => {
    const snap = healthyNodes.map((n) => ({
      ...n,
      activeJobs: (slotUsage.get(n.nodeId) ?? 0),
    }));
    const withSpace = snap.filter((n) => n.activeJobs < n.maxSlots);
    const pick = selectBestNode(withSpace, config, {
      explicitNode: job.node,
      requiredProvider: job.requiredProvider ?? job.exec?.provider,
      requiredCapabilities: job.requiredCapabilities,
    });
    if (!pick) return null;
    slotUsage.set(pick.node.id, (slotUsage.get(pick.node.id) ?? 0) + 1);
    return pick.observation;
  };

  const releaseNode = (nodeId: string) => {
    slotUsage.set(nodeId, Math.max(0, (slotUsage.get(nodeId) ?? 1) - 1));
  };

  const workers = Array.from({ length: maxParallel }, async () => {
    while (queue.length > 0) {
      let pickedIdx = -1;
      let pickedNode: NodeObservation | null = null;
      for (let i = 0; i < queue.length; i++) {
        const candidateNode = acquireNodeForJob(queue[i]);
        if (candidateNode) {
          pickedIdx = i;
          pickedNode = candidateNode;
          break;
        }
      }
      if (pickedIdx === -1 || !pickedNode) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }

      const [job] = queue.splice(pickedIdx, 1);
      opts.onProgress?.({
        jobId: job.id,
        nodeId: pickedNode.nodeId,
        phase: "start",
        completed,
        total: jobs.length,
        succeeded,
        failed,
      });

      let res: WorkloadResult;
      try {
        res = await dispatchWorkload(
          config,
          { ...job, node: pickedNode.nodeId },
          { observations: [pickedNode] },
        );
      } finally {
        releaseNode(pickedNode.nodeId);
      }

      results.push(res);
      completed++;
      if (res.ok) succeeded++;
      else failed++;

      opts.onProgress?.({
        jobId: job.id,
        nodeId: res.nodeId,
        phase: res.ok ? "done" : "failed",
        completed,
        total: jobs.length,
        succeeded,
        failed,
        result: res,
      });
    }
  });

  await Promise.all(workers);
  return results;
}
