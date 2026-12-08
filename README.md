# nu3

DRY backbone, model router, auth token mover, observer, and generic multi-node workload distributor across **`claude`**, **`agy`**, **`cx`** ([codex-plus](https://github.com/lofcz/codex-plus)), and **`codex`** CLIs.

Designed for fast-moving model landscapes where subscriptions and best-in-class models shift every ~2 weeks: flip a provider off or change a role's primary model once, and every pipeline backed by `nu3` adapts immediately.

## Features

- **Unified 4-CLI Provider Layer (`claude`, `agy`, `cx`, `codex`):**
  - Explicitly recognizes **`cx` (codex-plus)** vs upstream **`codex`** capabilities (`--account <name|auto>`, multi-account `cx-accounts/`, custom `wire_api = "chat"|"anthropic"`, named profiles, `/workflows`, `--remote`).
  - Toggle any provider on/off (`nu3 provider disable agy`) when subscriptions lapse or models underperform.
  - Role-based routing (`core`, `aux`, `infer`, `cluster`, `deep`, or custom roles) with ordered primary → fallback chains.
  - Drop-in `nu3 fcx exec ...` compatibility shim translating factory calls across any enabled CLI with anti-stall watchdogs, retries, normalized NDJSON output, and usage telemetry.
- **Full Cluster & Provider Observability (`nu3 status` / `nu3 observe`):**
  - Inspects all configured nodes (`local`, `winpc`, `mlserver`, etc.) in parallel: connectivity, latency, GPUs, load, health checks, installed CLI versions, capability badges, auth/subscription metadata (zero raw secrets printed), live quotas, and active processes.
- **Safe Auth / Token Movement Between Systems (`nu3 auth`):**
  - `nu3 auth status` across all nodes and providers (supports Docker host bind-mounts and `cx` named accounts).
  - `nu3 auth push | pull | sync` with automatic timestamped target backups, strict `0600`/`0700` permissions, ephemeral relay for remote-to-remote transfers, and `--dry-run`.
- **JSON-Driven Generic Workload Distributor (`nu3 dispatch` & `nu3 pool`):**
  - Declarative JSON config (`~/.config/nu3/config.json` + optional repo-local `nu3.json` override, validated by [`schemas/nu3.schema.json`](schemas/nu3.schema.json)) describing connections, protocols (`local`, `ssh`, `ssh+docker`), capabilities (`gpu`, `factory`, `heavy`, etc.), health checks, and `rsync` workspace sync roots.
  - Dispatches single commands or continuous multi-node slot-refilling job pools with workspace push, periodic live pull, timeout cleanup, and final pull.

## Quickstart

```bash
# Install locally into ~/.local/bin/nu3
bun run install:local

# Initialize ~/.config/nu3/config.json (auto-discovers local, winpc, mlserver from ~/.ssh/config)
nu3 init

# Observe all nodes, CLIs, auth, and live quotas
nu3 status

# Switch models / providers in one command
nu3 provider disable cx
nu3 route set core claude:claude-opus-4-6 --effort high
nu3 route set aux agy:gemini-4-hydrogen-low
nu3 route resolve core

# Move auth tokens safely between nodes (preview with --dry-run)
nu3 auth status
nu3 auth push agy winpc --dry-run
nu3 auth sync cx --from local --to winpc,mlserver --account work

# Distribute workloads generically
nu3 dispatch --cap gpu -- nvidia-smi
nu3 pool jobs.jsonl --concurrency 32
```

## Library Usage (TypeScript / Bun)

```ts
import { loadConfig, resolveRoleTargets, execAgent, probeCluster, dispatchWorkload } from "nu3";

const { config } = loadConfig();
const [primary] = resolveRoleTargets(config, "core");
const result = await execAgent({ role: "infer", prompt: "...", jsonSchemaPath: "schema.json" }, config);
```

## License

MIT
