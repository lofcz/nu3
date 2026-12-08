import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { DEFAULT_USAGE_LOG_PATH, expandHome, loadConfig, resolveRoleTargets } from "../config.ts";
import type {
  EffortLevel,
  ExecRequest,
  ExecResult,
  ExecUsage,
  Nu3Config,
  ProviderId,
  RouteTarget,
} from "../types.ts";
import { getProviderCapabilities } from "./capabilities.ts";

function extractTopLevelJsonObjects(text: string): string[] {
  const found: string[] = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") {
      if (depth++ === 0) start = i;
    } else if (ch === "}" && depth > 0 && --depth === 0) {
      found.push(text.slice(start, i + 1));
    }
  }
  return found;
}

function decoratePrompt(
  prompt: string,
  opts: { images?: string[]; nativeImageFlag: boolean; jsonSchemaPath?: string },
): string {
  let full = prompt;
  if (opts.images && opts.images.length > 0 && !opts.nativeImageFlag) {
    full =
      `ATTACHED IMAGES: the task below refers to attached images. Before anything else, open and look at each of these image files with your file viewing tool, in this order (numbered 1..${opts.images.length}):\n` +
      opts.images.map((p, idx) => `${idx + 1}. ${p}`).join("\n") +
      "\nLook at them again at full size whenever the task needs visual detail.\n\n" +
      full;
  }
  if (opts.jsonSchemaPath) {
    full +=
      "\n\nYour final answer must be only the JSON object required by the response schema, with no prose and no code fences.";
  }
  if (Buffer.byteLength(full) > 100_000) {
    const tmpPath = `/tmp/nu3-prompt-${crypto.randomUUID()}.md`;
    writeFileSync(tmpPath, full, "utf8");
    full = `Your complete task is in the file ${tmpPath}. Read the whole file first (all of it, in chunks if needed), then do exactly what it says.`;
  }
  return full;
}

export interface BuiltProviderInvocation {
  bin: string;
  args: string[];
  stdinInput?: string;
}

/**
 * Translates a canonical ExecRequest + resolved RouteTarget into the exact binary & CLI flags
 * for claude, agy, cx (codex-plus), or upstream codex.
 */
export function buildProviderInvocation(
  config: Nu3Config,
  target: RouteTarget,
  req: ExecRequest,
): BuiltProviderInvocation {
  const provider = target.provider;
  const caps = getProviderCapabilities(provider);
  const bin = config.providers[provider]?.bin || provider;
  const fullPrompt = decoratePrompt(req.prompt, {
    images: req.images,
    nativeImageFlag: caps.nativeImageFlag,
    jsonSchemaPath: req.jsonSchemaPath,
  });

  if (provider === "agy") {
    const args = ["-p", fullPrompt, "--dangerously-skip-permissions", "--output-format", "stream-json"];
    if (target.model) args.push("--model", target.model);
    if (target.effort) args.push("--effort", target.effort);
    if (req.resumeThreadId) args.push("--conversation", req.resumeThreadId);
    if (req.jsonSchemaPath) args.push("--json-schema", req.jsonSchemaPath);
    for (const d of req.addDirs ?? []) args.push("--add-dir", d);
    if (target.extraArgs?.length) args.push(...target.extraArgs);
    return { bin, args };
  }

  if (provider === "claude") {
    const args = [
      "-p",
      fullPrompt,
      "--dangerously-skip-permissions",
      "--output-format",
      "stream-json",
      "--verbose",
    ];
    if (target.model) args.push("--model", target.model);
    if (target.effort) args.push("--effort", target.effort);
    if (req.resumeThreadId) args.push("--resume", req.resumeThreadId);
    if (req.jsonSchemaPath) {
      // Claude --json-schema accepts inline JSON schema string
      const schemaContent = readFileSync(req.jsonSchemaPath, "utf8");
      args.push("--json-schema", schemaContent);
    }
    for (const d of req.addDirs ?? []) args.push("--add-dir", d);
    if (target.extraArgs?.length) args.push(...target.extraArgs);
    return { bin, args };
  }

  // cx (codex-plus) or upstream codex
  const args: string[] = [];
  if (target.profile && caps.profiles) {
    args.push("-p", target.profile);
  }
  args.push("exec");
  if (req.resumeThreadId) {
    args.push("resume", req.resumeThreadId);
  }
  if (provider === "cx" && target.account && caps.multiAccount) {
    args.push("--account", target.account);
  }
  if (target.model && !target.profile) {
    args.push("-m", target.model);
  }
  if (target.effort && caps.effortControl) {
    args.push("-c", `model_reasoning_effort="${target.effort}"`);
  }
  for (const img of req.images ?? []) {
    args.push("-i", img);
  }
  if (req.jsonSchemaPath) {
    args.push("--output-schema", req.jsonSchemaPath);
  }
  if (req.outputFile) {
    args.push("-o", req.outputFile);
  }
  if (req.cwd) {
    args.push("-C", req.cwd);
  }
  args.push("--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check", "--json");
  if (target.extraArgs?.length) args.push(...target.extraArgs);
  args.push("-");
  return { bin, args, stdinInput: fullPrompt };
}

interface SingleRunOutcome {
  exitCode: number;
  status: string;
  threadId?: string;
  text: string;
  usage: ExecUsage;
  timedOut?: string;
  error?: string;
  durationSec: number;
}

async function runSingleProviderAttempt(
  config: Nu3Config,
  target: RouteTarget,
  req: ExecRequest,
): Promise<SingleRunOutcome> {
  const invocation = buildProviderInvocation(config, target, req);
  const idleTimeoutMs = req.idleTimeoutMs ?? 900_000;
  const stageTimeoutMs = req.stageTimeoutMs ?? 2_400_000;
  const startedAt = Date.now();

  return await new Promise<SingleRunOutcome>((resolvePromise) => {
    const child = spawn(invocation.bin, invocation.args, {
      cwd: req.cwd ?? process.cwd(),
      stdio: [invocation.stdinInput !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      detached: true,
    });

    let outBuf = "";
    let errText = "";
    let threadId = req.resumeThreadId;
    let emittedStart = false;
    let finalText = "";
    let rawStatus: string | undefined;
    let rawError: string | undefined;
    let usage: ExecUsage = {
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      thinking_tokens: 0,
    };

    let lastActivityAt = startedAt;
    let timedOutReason = "";
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const killChild = (sig: NodeJS.Signals) => {
      if (child.pid) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fall through
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Ignore
      }
    };

    const pollMs = Math.min(5_000, Math.max(250, Math.floor(Math.min(idleTimeoutMs, stageTimeoutMs) / 2)));
    const watchdog = setInterval(() => {
      if (timedOutReason) return;
      const now = Date.now();
      if (now - lastActivityAt >= idleTimeoutMs) {
        timedOutReason = `idle>${Math.round(idleTimeoutMs / 1000)}s`;
      } else if (now - startedAt >= stageTimeoutMs) {
        timedOutReason = `stage>${Math.round(stageTimeoutMs / 1000)}s`;
      }
      if (timedOutReason) {
        process.stderr.write(
          `[nu3] timeout (${timedOutReason}, provider=${target.provider}, model=${target.model}); terminating\n`,
        );
        killChild("SIGTERM");
        killTimer = setTimeout(() => killChild("SIGKILL"), 5_000);
        killTimer.unref?.();
      }
    }, pollMs);
    watchdog.unref?.();

    const emitStream = (obj: Record<string, unknown>) => {
      if (req.streamJson) {
        process.stdout.write(JSON.stringify(obj) + "\n");
      }
    };

    const handleLine = (line: string) => {
      if (!line.trim()) return;
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(line) as Record<string, unknown>;
      } catch {
        if (req.streamJson) process.stdout.write(line + "\n");
        return;
      }

      // Normalize thread/session start across agy, claude, cx, codex
      if (!emittedStart) {
        const cid =
          (typeof evt.conversation_id === "string" && evt.conversation_id) ||
          (typeof evt.session_id === "string" && evt.session_id) ||
          (typeof evt.thread_id === "string" && evt.thread_id) ||
          undefined;
        if (cid) {
          threadId = cid;
          emittedStart = true;
          emitStream({ type: "thread.started", thread_id: cid, provider: target.provider });
        }
      }

      // Skip huge streaming deltas in logs
      if (
        evt.event === "step_update" &&
        evt.step_update &&
        typeof (evt.step_update as Record<string, unknown>).text_delta !== "undefined"
      ) {
        return;
      }

      // agy result event
      if (evt.event === "result" && evt.result && typeof evt.result === "object") {
        const r = evt.result as Record<string, unknown>;
        if (typeof r.status === "string") rawStatus = r.status;
        if (typeof r.response === "string") finalText = r.response;
        if (typeof r.error === "string") rawError = r.error;
        if (r.usage && typeof r.usage === "object") {
          const u = r.usage as Record<string, number>;
          usage = {
            input_tokens: (u.input_tokens ?? 0) + (u.cache_read_tokens ?? 0),
            cached_input_tokens: u.cache_read_tokens ?? 0,
            output_tokens: (u.output_tokens ?? 0) + (u.thinking_tokens ?? 0),
            thinking_tokens: u.thinking_tokens ?? 0,
          };
        }
      }

      // claude stream-json result event
      if (evt.type === "result") {
        rawStatus = evt.is_error ? "ERROR" : "SUCCESS";
        if (typeof evt.result === "string") finalText = evt.result;
        if (evt.structured_output && typeof evt.structured_output === "object") {
          finalText = JSON.stringify(evt.structured_output);
        }
        if (evt.usage && typeof evt.usage === "object") {
          const u = evt.usage as Record<string, number>;
          usage = {
            input_tokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
            cached_input_tokens: u.cache_read_input_tokens ?? 0,
            output_tokens: u.output_tokens ?? 0,
            thinking_tokens: 0,
          };
        }
      }

      // cx / codex NDJSON events
      if (evt.type === "item.completed" && evt.item && typeof evt.item === "object") {
        const item = evt.item as Record<string, unknown>;
        if (item.type === "agent_message" && typeof item.text === "string") {
          finalText = item.text;
        }
      }
      if (evt.type === "turn.completed" && evt.usage && typeof evt.usage === "object") {
        const u = evt.usage as Record<string, number>;
        usage = {
          input_tokens: u.input_tokens ?? usage.input_tokens,
          cached_input_tokens: u.cached_input_tokens ?? usage.cached_input_tokens,
          output_tokens: u.output_tokens ?? usage.output_tokens,
          thinking_tokens: u.thinking_tokens ?? usage.thinking_tokens,
        };
      }
      if (evt.type === "error" && typeof evt.message === "string") {
        rawError = evt.message;
      }

      if (req.streamJson) {
        process.stdout.write(line + "\n");
      }
    };

    child.stdout?.on("data", (d: Buffer) => {
      lastActivityAt = Date.now();
      outBuf += d.toString("utf8");
      let nl: number;
      while ((nl = outBuf.indexOf("\n")) >= 0) {
        const line = outBuf.slice(0, nl);
        outBuf = outBuf.slice(nl + 1);
        handleLine(line);
      }
    });

    child.stderr?.on("data", (d: Buffer) => {
      lastActivityAt = Date.now();
      const s = d.toString("utf8");
      errText += s;
      if (req.streamJson) process.stderr.write(s);
    });

    const finalize = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      if (killTimer) clearTimeout(killTimer);
      if (outBuf.trim()) handleLine(outBuf);

      let text = timedOutReason ? "" : finalText;
      let status = timedOutReason
        ? "TIMEOUT"
        : rawStatus ?? (code === 0 ? "SUCCESS" : "ERROR");

      if (req.jsonSchemaPath && !timedOutReason && text) {
        const validObjs = extractTopLevelJsonObjects(text).filter((cand) => {
          try {
            JSON.parse(cand);
            return true;
          } catch {
            return false;
          }
        });
        if (validObjs.length > 0) {
          text = validObjs[validObjs.length - 1];
        } else {
          status = "BAD_JSON";
        }
      }

      if (req.outputFile && text && status === "SUCCESS") {
        mkdirSync(dirname(req.outputFile), { recursive: true });
        writeFileSync(req.outputFile, text, "utf8");
      }

      resolvePromise({
        exitCode: status === "SUCCESS" ? 0 : code || 1,
        status,
        threadId,
        text,
        usage,
        timedOut: timedOutReason || undefined,
        error: rawError || (status !== "SUCCESS" ? errText.trim().slice(-400) || status : undefined),
        durationSec: (Date.now() - startedAt) / 1000,
      });
    };

    child.on("error", (err) => {
      rawError = err.message;
      finalize(1);
    });
    child.on("close", (code) => finalize(code));

    if (invocation.stdinInput !== undefined && child.stdin) {
      child.stdin.write(invocation.stdinInput);
      child.stdin.end();
    }
  });
}

/**
 * Executes an agent prompt through the configured role/provider with automatic retries
 * and cross-provider fallback across enabled targets.
 */
export async function execAgent(
  req: ExecRequest,
  explicitConfig?: Nu3Config,
): Promise<ExecResult> {
  const config = explicitConfig ?? loadConfig({ cwd: req.cwd }).config;
  const roleName = req.role ?? "core";
  const targets = resolveRoleTargets(config, roleName, {
    provider: req.provider,
    model: req.model,
    effort: req.effort,
    profile: req.profile,
    account: req.account,
    node: req.node,
  });

  const roleCfg = config.roles[roleName];
  const idleTimeoutMs = req.idleTimeoutMs ?? roleCfg?.idleTimeoutMs ?? 900_000;
  const stageTimeoutMs = req.stageTimeoutMs ?? roleCfg?.stageTimeoutMs ?? 2_400_000;
  const maxRetries = req.maxRetries ?? 1;
  const retryDelayMs = req.retryDelayMs ?? 10_000;

  const attempts: ExecResult["attempts"] = [];
  const candidates = req.noFallback ? targets.slice(0, 1) : targets;
  let lastOutcome: SingleRunOutcome | null = null;
  let lastTarget = candidates[0];
  const startedAll = Date.now();

  for (const target of candidates) {
    lastTarget = target;
    let outcome = await runSingleProviderAttempt(config, target, {
      ...req,
      idleTimeoutMs,
      stageTimeoutMs,
    });
    attempts.push({
      provider: target.provider,
      model: target.model,
      status: outcome.status,
      error: outcome.error,
      durationSec: outcome.durationSec,
    });

    let retry = 0;
    while (
      retry < maxRetries &&
      outcome.status !== "SUCCESS" &&
      (outcome.durationSec < 60 || Boolean(outcome.timedOut?.startsWith("idle")))
    ) {
      retry++;
      const waitMs = outcome.timedOut ? Math.min(retryDelayMs, 5_000) : retryDelayMs;
      await new Promise((r) => setTimeout(r, waitMs));
      outcome = await runSingleProviderAttempt(config, target, {
        ...req,
        idleTimeoutMs,
        stageTimeoutMs,
      });
      attempts.push({
        provider: target.provider,
        model: target.model,
        status: outcome.status,
        error: outcome.error,
        durationSec: outcome.durationSec,
      });
    }

    lastOutcome = outcome;
    if (outcome.status === "SUCCESS") break;

    if (!req.noFallback && candidates.length > 1) {
      process.stderr.write(
        `[nu3] ${target.provider}:${target.model} failed (${outcome.status}); trying next fallback target...\n`,
      );
    }
  }

  const outcome = lastOutcome!;
  if (req.streamJson) {
    process.stdout.write(
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: outcome.text },
      }) + "\n",
    );
    process.stdout.write(
      JSON.stringify({ type: "turn.completed", usage: outcome.usage }) + "\n",
    );
  }

  const usageLogPath = expandHome(config.usageLogPath || DEFAULT_USAGE_LOG_PATH);
  try {
    mkdirSync(dirname(usageLogPath), { recursive: true });
    appendFileSync(
      usageLogPath,
      JSON.stringify({
        at: new Date().toISOString(),
        role: roleName,
        provider: lastTarget.provider,
        model: lastTarget.model,
        status: outcome.status,
        threadId: outcome.threadId,
        resumed: Boolean(req.resumeThreadId),
        cwd: req.cwd ?? process.cwd(),
        images: req.images?.length ?? 0,
        schema: Boolean(req.jsonSchemaPath),
        seconds: Math.round((Date.now() - startedAll) / 1000),
        usage: outcome.usage,
        error: outcome.error,
        label: req.label ?? req.prompt.replace(/\s+/g, " ").slice(0, 120),
      }) + "\n",
    );
  } catch {
    // Usage log failure is non-fatal
  }

  return {
    ok: outcome.status === "SUCCESS",
    exitCode: outcome.exitCode,
    provider: lastTarget.provider,
    model: lastTarget.model,
    nodeId: lastTarget.node ?? "local",
    role: roleName,
    threadId: outcome.threadId,
    text: outcome.text,
    status: outcome.status,
    timedOut: outcome.timedOut,
    error: outcome.error,
    durationSec: (Date.now() - startedAll) / 1000,
    usage: outcome.usage,
    attempts,
  };
}

/**
 * Drop-in replacement for `fcx` / `acx.ts`: accepts `cx exec ...` style arguments,
 * classifies core vs aux stage automatically (matching acx.ts), and executes through
 * nu3's configured role routes across claude / agy / cx / codex!
 */
export async function runFcxCompat(argv: string[]): Promise<number> {
  if (argv[0] !== "exec") {
    console.error("nu3 fcx: only 'exec' subcommand is supported");
    return 2;
  }

  const VALUE = new Set([
    "-m",
    "--model",
    "-c",
    "--config",
    "-o",
    "--output-last-message",
    "--output-schema",
    "-C",
    "--cd",
    "--sandbox",
    "-s",
    "-p",
    "--profile",
    "--account",
    "--color",
  ]);

  const images: string[] = [];
  let outputFile = "";
  let schemaPath = "";
  let cwd = process.cwd();
  let resumeThreadId = "";
  let profile: string | undefined;
  let account: string | undefined;
  let explicitEffort: EffortLevel | undefined;
  const positional: string[] = [];

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-i" || a === "--image") {
      images.push(argv[++i]);
      continue;
    }
    if (a === "-o" || a === "--output-last-message") {
      outputFile = argv[++i];
      continue;
    }
    if (a === "--output-schema") {
      schemaPath = argv[++i];
      continue;
    }
    if (a === "-C" || a === "--cd") {
      cwd = argv[++i];
      continue;
    }
    if (a === "-p" || a === "--profile") {
      profile = argv[++i];
      continue;
    }
    if (a === "--account") {
      account = argv[++i];
      continue;
    }
    if (a === "-c" || a === "--config") {
      const val = argv[++i] ?? "";
      const eff = val.match(/model_reasoning_effort\s*=\s*"?(low|medium|high|xhigh|max)"?/i);
      if (eff) explicitEffort = eff[1].toLowerCase() as EffortLevel;
      continue;
    }
    if (VALUE.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("-") && a !== "-") continue;
    if (a === "resume" && !resumeThreadId && i + 1 < argv.length && /^[0-9a-f-]{36}$/i.test(argv[i + 1])) {
      resumeThreadId = argv[++i];
      continue;
    }
    positional.push(a);
  }

  let prompt = positional.length ? positional[positional.length - 1] : "-";
  if (prompt === "-") {
    prompt = readFileSync(0, "utf8");
  }

  const isCore =
    Boolean(resumeThreadId) ||
    /(?:^|[^A-Za-z0-9_-])(SPEC-TASK\.md|SOL-TASK\.md)(?:$|[^A-Za-z0-9_-])/.test(prompt);
  const role = process.env.NU3_ROLE || (isCore ? "core" : "aux");

  const result = await execAgent({
    prompt,
    role,
    provider: (process.env.NU3_PROVIDER as ProviderId | undefined) || undefined,
    model: process.env.NU3_MODEL || undefined,
    effort: explicitEffort,
    profile,
    account,
    cwd,
    images,
    jsonSchemaPath: schemaPath || undefined,
    outputFile: outputFile || undefined,
    resumeThreadId: resumeThreadId || undefined,
    streamJson: true,
    label: process.env.ACX_LABEL,
  });

  return result.exitCode;
}
