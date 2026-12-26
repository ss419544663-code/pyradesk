import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { Blueprint, BlueprintNode, BlueprintSchema, validatePyramidTopology } from "./schema.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function resolveBlueprintsDir(): string {
  const candidates = [
    path.resolve(__dirname, "../../blueprints"),
    path.resolve(process.cwd(), "blueprints"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return candidates[0]!;
}

export function loadBlueprintFromFile(filePath: string): Blueprint {
  const rawText = fs.readFileSync(filePath, "utf8");
  const parsed = filePath.endsWith(".json") ? JSON.parse(rawText) : YAML.parse(rawText);
  const blueprint = BlueprintSchema.parse(parsed);
  validatePyramidTopology(blueprint);
  return blueprint;
}

export function loadBuiltInBlueprints(): Blueprint[] {
  const dir = resolveBlueprintsDir();
  if (!fs.existsSync(dir)) return [];
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml") || f.endsWith(".json"))
    .sort();
  return files.map((file) => loadBlueprintFromFile(path.join(dir, file)));
}

export function getBlueprintByIdOrPath(idOrPath: string): Blueprint {
  if (fs.existsSync(idOrPath) && fs.statSync(idOrPath).isFile()) {
    return loadBlueprintFromFile(idOrPath);
  }
  const builtIns = loadBuiltInBlueprints();
  const match = builtIns.find((b) => b.id === idOrPath);
  if (!match) {
    const names = builtIns.map((b) => b.id).join(", ");
    throw new Error(`Blueprint "${idOrPath}" not found. Available built-in blueprints: ${names || "none"}`);
  }
  return match;
}

export interface CustomBranchInput {
  name: string;
  gate?: boolean;
  tasks: string[];
}

/**
 * Dynamically synthesize a valid 4-tier single-upward pyramid blueprint from user-defined branches.
 */
export function buildCustomPyramidBlueprint(params: {
  id?: string;
  name: string;
  goal: string;
  branches: CustomBranchInput[];
}): Blueprint {
  const slug = (params.id || params.name)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "custom-pyramid";

  const nodes: BlueprintNode[] = [
    {
      id: "l0-apex",
      parentId: null,
      title: `${params.name} — Apex Verdict`,
      titleZh: `${params.name} · 顶层总决算`,
      role: "Apex Decision Synthesizer",
      roleZh: "顶层决策节点",
      prompt: `Produce the final executive deliverable and Go/No-Go decision for "{{goal}}".`,
      gate: false,
    },
    {
      id: "l1-director",
      parentId: "l0-apex",
      title: "Program Director",
      titleZh: "项目总控汇总器",
      role: "Cross-Branch Reducer",
      roleZh: "总控归约节点",
      prompt: `Reconcile all L2 branch envelopes for "{{goal}}" into a single structured executive summary.`,
      gate: false,
    },
  ];

  params.branches.forEach((branch, bi) => {
    const leadId = `l2-branch-${bi + 1}`;
    nodes.push({
      id: leadId,
      parentId: "l1-director",
      title: branch.name,
      titleZh: branch.name,
      role: branch.gate ? "Branch Lead (Human Gate)" : "Branch Lead",
      roleZh: branch.gate ? "分支主管（人工门禁）" : "分支主管",
      prompt: `Synthesize all atomic worker envelopes under "${branch.name}" for "{{goal}}".`,
      gate: Boolean(branch.gate),
      gateReason: branch.gate
        ? `Manual verification required before "${branch.name}" transmits upward to Program Director.`
        : undefined,
      gateReasonZh: branch.gate
        ? `放行前需人工审核「${branch.name}」的汇总结果。`
        : undefined,
    });

    branch.tasks.forEach((task, ti) => {
      nodes.push({
        id: `l3-b${bi + 1}-t${ti + 1}`,
        parentId: leadId,
        title: task,
        titleZh: task,
        role: "Atomic Worker",
        roleZh: "原子执行 Agent",
        prompt: `Execute isolated sub-task "${task}" for "{{goal}}" and emit a strict upward envelope.`,
        gate: false,
      });
    });
  });

  const bp = BlueprintSchema.parse({
    id: slug,
    name: params.name,
    nameZh: params.name,
    version: "1.0.0",
    category: "custom",
    description: `Custom single-upward pyramid for ${params.goal}`,
    descriptionZh: `自定义单向上报金字塔：${params.goal}`,
    defaultGoal: params.goal,
    defaultGoalZh: params.goal,
    envelopeBudgetTokens: 300,
    nodes,
  });
  validatePyramidTopology(bp);
  return bp;
}
