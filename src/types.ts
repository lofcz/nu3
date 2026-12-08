export type ProviderId = "claude" | "agy" | "cx" | "codex";

export const ALL_PROVIDERS: readonly ProviderId[] = ["claude", "agy", "cx", "codex"] as const;

export type NodeProtocol = "local" | "ssh" | "ssh+docker";

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export interface ProviderCapabilities {
  /** Supports --account <name|auto> isolated multi-account switching (cx only). */
  multiAccount: boolean;
  /** Supports custom wire protocols (chat, anthropic, responses) via config.toml (cx only). */
  customWireApi: boolean;
  /** Supports named -p/--profile switching from config.toml (cx + codex). */
  profiles: boolean;
  /** Supports native -i/--image flag (cx + codex) vs prompt-attached file read instructions (agy + claude). */
  nativeImageFlag: boolean;
  /** Supports strict JSON schema output (--json-schema or --output-schema). */
  jsonSchema: boolean;
  /** Supports session/thread resume by ID. */
  sessionResume: boolean;
  /** Supports reasoning effort flag (--effort or -c model_reasoning_effort=...). */
  effortControl: boolean;
  /** Supports live quota inspection CLI/file (agy usage, cx-account-quota.json, claude credentials). */
  quotaInspect: boolean;
  /** Supports dynamic multi-agent workflows (/workflows in cx). */
  workflows: boolean;
  /** Supports remote app server (--remote / --remote-control). */
  remoteServer: boolean;
}

export interface ProviderConfig {
  /** Toggle off when subscription is inactive or models are underperforming. */
  enabled: boolean;
  /** Binary name or absolute path (overridable per node). */
  bin?: string;
  /** Default model when invoked without explicit model. */
  defaultModel?: string;
  /** Default reasoning effort. */
  defaultEffort?: EffortLevel;
  /** Default cx/codex profile (e.g. "haiku") or account (e.g. "auto"). */
  defaultProfile?: string;
  defaultAccount?: string;
  /** Optional priority hint (higher = preferred when multiple providers match). */
  priority?: number;
  /** Human note (e.g. "Max 20x sub active", "Paused until next release"). */
  note?: string;
}

export interface RouteTarget {
  provider: ProviderId;
  model: string;
  effort?: EffortLevel;
  profile?: string;
  account?: string;
  /** Optional preferred node ID (e.g. "winpc", "mlserver", "local"). */
  node?: string;
  /** Optional extra CLI args passed directly to provider binary. */
  extraArgs?: string[];
}

export interface RoleRouteConfig {
  description?: string;
  /** Ordered primary + fallback targets; first enabled & healthy target wins. */
  targets: RouteTarget[];
  /** Optional per-role timeout overrides in ms. */
  idleTimeoutMs?: number;
  stageTimeoutMs?: number;
}

export interface NodeHealthCheck {
  type: "http" | "command" | "docker_running";
  name: string;
  /** For type="http": URL checked inside node (or container for ssh+docker). */
  url?: string;
  /** Allowed HTTP status codes (default [200]). */
  expectStatus?: number[];
  /** For type="command": shell command expected to exit 0. */
  command?: string;
  /** Timeout in ms (default 5000). */
  timeoutMs?: number;
  /** If true, failing this check marks the node ineligible for dispatch. */
  required?: boolean;
}

export interface NodeAuthLocation {
  /** Host-side path (reachable via ssh/rsync even when execution runs inside docker!). */
  hostPath: string;
  /** Optional extra files or directories (e.g. cx-accounts, config.toml). */
  extraPaths?: string[];
  /** Container-side mount path if different from hostPath. */
  containerPath?: string;
}

export interface NodeSyncRule {
  /** Local root directory mapped to remote root. */
  localRoot: string;
  /** Remote host-side directory (used by rsync). */
  remoteHostRoot: string;
  /** Remote execution-side directory (e.g. container mount path, defaults to remoteHostRoot). */
  remoteExecRoot?: string;
  /** Default rsync exclude patterns. */
  excludes?: string[];
}

export interface NodeConfig {
  id: string;
  description?: string;
  enabled: boolean;
  protocol: NodeProtocol;
  /** SSH host alias or user@host (for ssh and ssh+docker). */
  sshHost?: string;
  /** Optional explicit SSH port (if not in ~/.ssh/config). */
  sshPort?: number;
  /** Docker container name (for ssh+docker). */
  container?: string;
  /** Auto-start docker container if stopped (default true for ssh+docker). */
  autoStartContainer?: boolean;
  /** Additional PATH entries prepended for non-interactive remote shells. */
  extraPath?: string[];
  /** Priority for automatic scheduler selection (higher = preferred). */
  priority: number;
  /** Maximum parallel workload slots on this node. */
  maxSlots: number;
  /** Arbitrary capability tags (e.g. ["gpu", "rtx-a5000", "factory", "heavy", "playwright"]). */
  capabilities: string[];
  /** Providers available on this node (map of provider -> binary path override or true). */
  providers: Partial<Record<ProviderId, string | boolean>>;
  /** Host-accessible auth paths per provider for `nu3 auth push/pull/sync`. */
  authPaths?: Partial<Record<ProviderId, NodeAuthLocation>>;
  /** Optional named workspace sync mappings (e.g. "production", "repo", "work-now"). */
  syncRoots?: Record<string, NodeSyncRule>;
  /** Health checks evaluated during probe/dispatch. */
  healthChecks?: NodeHealthCheck[];
  /** Default env vars injected into dispatched jobs on this node. */
  env?: Record<string, string>;
}

export interface Nu3Config {
  version: 1;
  /** Path to usage telemetry JSONL log. */
  usageLogPath?: string;
  /** Default node preference order when no explicit node is given. */
  defaultNodeOrder?: string[];
  /** Global provider toggles and defaults. */
  providers: Record<ProviderId, ProviderConfig>;
  /** Role -> ordered target fallback chains. */
  roles: Record<string, RoleRouteConfig>;
  /** Cluster node definitions (connections, protocols, capabilities). */
  nodes: Record<string, NodeConfig>;
}

export interface QuotaWindowInfo {
  label: string;
  remainingPercent: number | null;
  disabled?: boolean;
  resetsAt?: string;
  raw?: string;
}

export interface ProviderAuthStatus {
  provider: ProviderId;
  nodeId: string;
  authenticated: boolean;
  method?: string;
  account?: string;
  subscription?: string;
  tier?: string;
  expiresAt?: string;
  expired?: boolean;
  accounts?: string[];
  activeAccount?: string;
  profiles?: string[];
  files: Array<{ path: string; exists: boolean; sizeBytes?: number; mtime?: string }>;
  note?: string;
}

export interface ProviderQuotaStatus {
  provider: ProviderId;
  nodeId: string;
  available: boolean;
  windows: QuotaWindowInfo[];
  reason: string;
  checkedAt: string;
}

export interface ProviderObservation {
  provider: ProviderId;
  nodeId: string;
  enabled: boolean;
  installed: boolean;
  binaryPath?: string;
  version?: string;
  capabilities: ProviderCapabilities;
  auth: ProviderAuthStatus;
  quota?: ProviderQuotaStatus;
  activeProcesses: number;
}

export interface NodeHealthResult {
  name: string;
  ok: boolean;
  required: boolean;
  detail: string;
}

export interface NodeObservation {
  nodeId: string;
  protocol: NodeProtocol;
  enabled: boolean;
  reachable: boolean;
  latencyMs: number;
  hostname?: string;
  loadAvg?: string;
  gpus?: string[];
  activeJobs: number;
  maxSlots: number;
  capabilities: string[];
  healthChecks: NodeHealthResult[];
  healthy: boolean;
  providers: Partial<Record<ProviderId, ProviderObservation>>;
  error?: string;
}

export interface ExecRequest {
  prompt: string;
  role?: string;
  provider?: ProviderId;
  model?: string;
  effort?: EffortLevel;
  profile?: string;
  account?: string;
  node?: string;
  cwd?: string;
  images?: string[];
  addDirs?: string[];
  jsonSchemaPath?: string;
  outputFile?: string;
  resumeThreadId?: string;
  idleTimeoutMs?: number;
  stageTimeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  /** Stream normalized NDJSON events to stdout (compatible with fcx/acx). */
  streamJson?: boolean;
  /** Disable automatic fallback to next route target on fast failure. */
  noFallback?: boolean;
  /** Optional label written to usage telemetry log. */
  label?: string;
}

export interface ExecUsage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  thinking_tokens: number;
}

export interface ExecResult {
  ok: boolean;
  exitCode: number;
  provider: ProviderId;
  model: string;
  nodeId: string;
  role?: string;
  threadId?: string;
  text: string;
  status: string;
  timedOut?: string;
  error?: string;
  durationSec: number;
  usage: ExecUsage;
  attempts: Array<{
    provider: ProviderId;
    model: string;
    status: string;
    error?: string;
    durationSec: number;
  }>;
}

export interface WorkloadJob {
  id: string;
  /** Command string (run via bash -lc) OR structured agent exec spec. */
  command?: string;
  exec?: Omit<ExecRequest, "node">;
  /** Required node ID or capability tags. */
  node?: string;
  requiredProvider?: ProviderId;
  requiredCapabilities?: string[];
  /** Optional workspace sync using a named syncRoot + relative subpath (e.g. scioId). */
  syncRoot?: string;
  syncSubpath?: string;
  syncPullIntervalSec?: number;
  /** Timeout in ms (default 90m). */
  timeoutMs?: number;
  /** Extra environment variables. */
  env?: Record<string, string>;
  /** Optional pattern used to kill remote processes on timeout/cancel. */
  killPattern?: string;
}

export interface WorkloadResult {
  id: string;
  nodeId: string;
  ok: boolean;
  exitCode: number;
  timedOut: boolean;
  durationSec: number;
  stdoutTail: string;
  stderrTail: string;
  error?: string;
}
