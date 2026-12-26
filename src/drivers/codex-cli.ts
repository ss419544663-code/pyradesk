import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { MAX_ENVELOPE_SUMMARY_CHARS, parseEnvelopeJson } from "../core/schema.js";
import type { AgentDriver, DriverInput, DriverOutput } from "./types.js";

const SAFE_MODEL_RE = /^[a-zA-Z0-9._:/-]+$/;

export interface ResolvedSpawnSpec {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

function quoteCmdArg(arg: string): string {
  // Safe quoting for fixed internal args passed to cmd.exe /d /s /c
  if (/^[a-zA-Z0-9._:\\/-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

/**
 * Resolves a CLI binary across Windows (.cmd/.bat npm shims & .exe) and POSIX.
 * - Unwraps npm/Node `.cmd` shims (`%dp0%` or `%~dp0`) directly to `process.execPath` + `<script.js>`.
 * - For generic `.cmd`/`.bat` shims, invokes `cmd.exe /d /s /c` with `windowsVerbatimArguments: true`
 *   (zero Node DEP0190 `shell: true` warning, handles spaces in paths cleanly; prompt still flows over stdin).
 */
export function resolveCliBinary(
  bin: string,
  args: string[],
  platform: NodeJS.Platform = process.platform
): ResolvedSpawnSpec {
  if (platform !== "win32") {
    return { command: bin, args };
  }

  let resolvedPath = bin;
  if (!fs.existsSync(resolvedPath) && !bin.includes("\\") && !bin.includes("/")) {
    try {
      const found = execFileSync("where.exe", [bin], {
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      })
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      resolvedPath =
        found.find((p) => /\.exe$/i.test(p)) ??
        found.find((p) => /\.(cmd|bat)$/i.test(p)) ??
        found[0] ??
        bin;
    } catch {
      // Let spawn report ENOENT cleanly below
    }
  }

  if (/\.(cmd|bat)$/i.test(resolvedPath)) {
    try {
      if (fs.existsSync(resolvedPath)) {
        const shim = fs.readFileSync(resolvedPath, "utf8");
        const m = shim.match(/"%(?:~?dp0|dp0%)\\?([^"]+\.(?:c?m?js))"/i);
        if (m?.[1]) {
          const scriptPath = path.resolve(path.dirname(resolvedPath), m[1]);
          if (fs.existsSync(scriptPath)) {
            return { command: process.execPath, args: [scriptPath, ...args] };
          }
        }
      }
    } catch {
      // Fall back to cmd.exe wrapper below
    }

    const comspec = process.env.ComSpec || "cmd.exe";
    const cmdLine = `"${[quoteCmdArg(resolvedPath), ...args.map(quoteCmdArg)].join(" ")}"`;
    return {
      command: comspec,
      args: ["/d", "/s", "/c", cmdLine],
      windowsVerbatimArguments: true,
    };
  }

  return { command: resolvedPath, args };
}

function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      return;
    } catch {
      // Fallback to direct kill
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already exited
  }
}

export function runCodexSubprocess(opts: {
  bin: string;
  args: string[];
  stdinPrompt: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error("Aborted"));
      return;
    }

    const spec = resolveCliBinary(opts.bin, opts.args);
    const child = spawn(spec.command, spec.args, {
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve({ stdout, stderr });
    };

    const onAbort = () => {
      killProcessTree(child);
      finish(new Error("Codex CLI execution aborted"));
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      killProcessTree(child);
      finish(new Error(`Codex CLI timed out after ${opts.timeoutMs}ms`));
    }, opts.timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (c: string) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += c;
    });
    child.stderr?.on("data", (c: string) => {
      if (stderr.length < 1024 * 1024) stderr += c;
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      const hint =
        err.code === "ENOENT"
          ? `Codex CLI ("${opts.bin}") was not found in PATH. Install @openai/codex or switch driver to mock / openai.`
          : `Codex CLI failed to start: ${err.message}`;
      finish(new Error(hint));
    });

    child.on("close", (code) => {
      if (code !== 0) {
        finish(new Error(`Codex CLI exited with code ${code}: ${stderr.trim() || stdout.trim()}`));
        return;
      }
      finish(null);
    });

    // Feed prompt strictly via stdin (never argv)
    child.stdin?.on("error", () => {});
    child.stdin?.write(opts.stdinPrompt, "utf8");
    child.stdin?.end();
  });
}

export interface CodexCliDriverOptions {
  bin?: string;
  model?: string;
  timeoutMs?: number;
}

export class CodexCliDriver implements AgentDriver {
  readonly name = "codex-cli";
  readonly defaultModel: string;
  private readonly bin: string;
  private readonly timeoutMs: number;

  constructor(opts?: CodexCliDriverOptions) {
    this.bin = opts?.bin ?? process.env.PYRADESK_CODEX_BIN ?? "codex";
    this.defaultModel = opts?.model ?? process.env.PYRADESK_CODEX_MODEL ?? "codex-default";
    const envTimeout = Number(process.env.PYRADESK_CODEX_TIMEOUT_MS);
    this.timeoutMs = opts?.timeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 120_000);
  }

  async execute(input: DriverInput, signal?: AbortSignal): Promise<DriverOutput> {
    const start = Date.now();
    const model = input.model || this.defaultModel;
    if (model && model !== "codex-default" && !SAFE_MODEL_RE.test(model)) {
      throw new Error(`Invalid Codex model identifier: "${model}"`);
    }

    const prompt = [
      `PyraDesk Isolated Node [${input.node.id} · L${input.node.tier} · ${input.node.title}]`,
      `Goal: ${input.goal}`,
      `Instruction: ${input.node.prompt}`,
      input.operatorFeedback ? `Operator Feedback: ${input.operatorFeedback}` : "",
      input.childEnvelopes.length > 0
        ? `Direct Children Envelopes:\n${JSON.stringify(input.childEnvelopes, null, 2)}`
        : "",
      `Respond ONLY with a single raw JSON object: {"headline":"...","summary":"...","metrics":{},"data":{},"artifacts":[],"blockers":[],"confidence":0.85}. Keep summary concise (<= ${input.envelopeBudgetTokens} tokens, <= ${MAX_ENVELOPE_SUMMARY_CHARS} chars).`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const tmpFile = path.join(
      os.tmpdir(),
      `pyradesk-codex-${process.pid}-${crypto.randomBytes(6).toString("hex")}.txt`
    );

    // Fixed safe arguments only — prompt is passed via stdin ("-")
    const args = ["exec", "--skip-git-repo-check", "--output-last-message", tmpFile];
    if (model && model !== "codex-default") {
      args.push("-m", model);
    }
    args.push("-");

    try {
      await runCodexSubprocess({
        bin: this.bin,
        args,
        stdinPrompt: prompt,
        timeoutMs: this.timeoutMs,
        signal,
      });

      if (!fs.existsSync(tmpFile)) {
        throw new Error("Codex CLI completed without writing --output-last-message file");
      }
      const lastMessage = fs.readFileSync(tmpFile, "utf8");
      const maxSummaryChars = Math.min(
        MAX_ENVELOPE_SUMMARY_CHARS,
        Math.max(600, input.envelopeBudgetTokens * 4)
      );
      // Strict JSON parse & sanitize — never silently fall back to fake success on malformed output
      const envelope = parseEnvelopeJson(lastMessage, {
        maxSummaryChars,
        fallbackHeadline: input.node.title,
      });

      const promptTokens = Math.ceil(prompt.length / 4);
      const completionTokens = Math.ceil(lastMessage.length / 4);
      return {
        envelope,
        usage: {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          costUsd: null,
          durationMs: Math.max(1, Date.now() - start),
        },
      };
    } finally {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // Ignore temp cleanup errors
      }
    }
  }
}
