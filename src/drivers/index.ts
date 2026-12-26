import type { DriverName } from "../core/schema.js";
import type { AgentDriver } from "./types.js";
import { MockDriver } from "./mock.js";
import { OpenAIDriver } from "./openai.js";
import { CodexCliDriver } from "./codex-cli.js";

export function createDriver(
  name: DriverName,
  opts?: { model?: string; minDelayMs?: number; maxDelayMs?: number }
): AgentDriver {
  switch (name) {
    case "mock":
      return new MockDriver({ minDelayMs: opts?.minDelayMs, maxDelayMs: opts?.maxDelayMs });
    case "openai":
      return new OpenAIDriver({ model: opts?.model });
    case "codex-cli":
      return new CodexCliDriver({ model: opts?.model });
  }
}

export * from "./types.js";
export { MockDriver, OpenAIDriver, CodexCliDriver };
