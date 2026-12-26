import type { AgentDriver, DriverInput, DriverOutput } from "./types.js";

interface MockPreset {
  headline: string;
  summary: string;
  metrics: Record<string, string | number | boolean>;
  blockers?: string[];
  artifacts?: string[];
  confidence?: number;
}

const TRADE_PRESETS: Record<string, MockPreset> = {
  "l3-mkt-amazon": {
    headline: "Top 20 avg $38.5 · 4.4★ · moderate brand fragmentation",
    summary:
      "Amazon US Top 20 listings cluster between $29.99 and $49.99 (median $38.50, avg 4.4★). Top 3 sellers hold 31% share, leaving room for differentiated anodized aluminum SKUs under $40.",
    metrics: { median_price_usd: 38.5, top3_share_pct: 31, avg_rating: 4.4 },
    artifacts: ["amazon-us-top20.csv"],
  },
  "l3-mkt-reviews": {
    headline: "Touch switch failure (34%) & dim output (21%) lead complaints",
    summary:
      "Analyzed 600 verified 1–3 star reviews: capacitive touch drift (34%), weak battery runtime under 6h (27%), and wobble on lightweight bases (21%) account for 82% of negative feedback.",
    metrics: { top_defect: "touch_drift_34pct", runtime_gap_pct: 27, sample_reviews: 600 },
  },
  "l3-mkt-pricing": {
    headline: "Sweet spot $34.90–$42.90 with 15% coupon anchor",
    summary:
      "Conversion drops sharply above $45 without a recognized lighting brand. Listing at $39.99 with a $3–$5 clip coupon maximizes perceived value while protecting contribution margin.",
    metrics: { target_retail_usd: 39.99, elasticity_cliff_usd: 45 },
  },
  "l3-mkt-eu": {
    headline: "DE/UK Q4–Q1 demand +42% · USB-C charging eliminates plug SKU split",
    summary:
      "Germany and UK lighting demand peaks Oct–Feb (+42% YoY). Shipping USB-C rechargeable units without AC wall bricks avoids EU/UK plug fragmentation and simplifies customs.",
    metrics: { peak_uplift_pct: 42, sku_consolidation: "USB-C only" },
  },
  "l3-mkt-keywords": {
    headline: "Launch CPC $1.18 · target 28% TACoS over 60 days",
    summary:
      "Core exact-match phrases ('cordless aluminum desk lamp', 'rechargeable table lamp') average $1.18 CPC with 11.4% conversion; initial 500-unit launch needs ~$1,800 PPC runway.",
    metrics: { avg_cpc_usd: 1.18, launch_ppc_usd: 1800, est_cvr_pct: 11.4 },
  },
  "l3-mkt-positioning": {
    headline: "Weighted octagonal base + stepless rotary dimmer + 5000mAh cell",
    summary:
      "Replace fragile touch pads with a tactile rotary dimmer, upgrade to 5000mAh 18h cell, and pair with recycled kraft gift packaging to capture gifting traffic.",
    metrics: { battery_mah: 5000, control_type: "rotary_dimmer", target_margin_lift_pct: 6.5 },
  },
  "l3-sup-cluster": {
    headline: "4 audited OEMs shortlisted in Zhongshan & Ningbo",
    summary:
      "Shortlisted 4 export-ready lighting factories (3 Zhongshan Guzhen, 1 Ningbo) holding ISO9001 and prior US/EU FBA export records; 2 already stock UL-listed USB-C charging PCBs.",
    metrics: { shortlisted_oems: 4, iso9001_verified: true, region: "Zhongshan/Ningbo" },
  },
  "l3-sup-bom": {
    headline: "Estimated BOM $8.10 (CNC aluminum shell + 5000mAh + LED driver)",
    summary:
      "Anodized aluminum body ($3.20), 5000mAh UN38.3 cell ($1.95), CRI>95 LED + rotary driver ($1.65), braided USB-C cable & drop-tested kraft box ($1.30). Total direct BOM ≈ $8.10.",
    metrics: { bom_usd: 8.1, led_cri: 95, battery_cert: "UN38.3" },
  },
  "l3-sup-moq": {
    headline: "FOB Shenzhen $9.40 @ 500u · $8.65 @ 1,000u · NRE $650",
    summary:
      "Negotiated starter batch at 500 units ($9.40 FOB) with minor base-die modification ($650 one-time NRE). At 1,000 units FOB drops to $8.65 with laser-etched brand logo included.",
    metrics: { fob_500_usd: 9.4, fob_1000_usd: 8.65, moq_units: 500, nre_usd: 650 },
  },
  "l3-sup-sample": {
    headline: "7d golden sample · 22d mass production · 3d aging QC",
    summary:
      "Engineering sample ships in 7 days; mass production takes 22 calendar days after deposit, plus 3 days for 100% 4-hour burn-in and carton drop-testing.",
    metrics: { sample_days: 7, mass_prod_days: 22, burnin_hours: 4 },
  },
  "l3-sup-qc": {
    headline: "AQL 2.5 Major / 4.0 Minor + 1.2m ISTA-1A drop test",
    summary:
      "Require pre-shipment 3rd-party inspection ($268) covering anodizing color delta, rotary switch torque, USB-C PD handshake, and 6-face 1.2m drop test before releasing 70% balance.",
    metrics: { aql_major: 2.5, inspection_usd: 268, payment_terms: "30/70 after QC" },
  },
  "l3-sup-rfq": {
    headline: "Bilingual technical RFQ pack ready (spec sheet + penalty clause)",
    summary:
      "Generated standardized bilingual RFQ detailing CRI>=95, 2700K–5000K CCT tolerance, UN38.3 test sheet delivery, and 1.5%/week late-delivery discount clause.",
    metrics: { rfq_ready: true, warranty_spares_pct: 2 },
    artifacts: ["rfq-desk-lamp-en-zh.md"],
  },
  "l3-cmp-hs": {
    headline: "HS 9405.21.00 · US total tariff 28.9% (MFN 3.9% + Sec 301)",
    summary:
      "Portable LED table lamps classify under US HTS 9405.21.00 (MFN 3.9% + 25% Section 301 = 28.9% effective duty). EU CN 9405 21 40 carries 2.7% duty plus local VAT.",
    metrics: { hs_code: "9405.21.00", us_total_duty_pct: 28.9, eu_duty_pct: 2.7 },
  },
  "l3-cmp-cert": {
    headline: "FCC-SDOC + UN38.3 + UL2054 cell report · $2,400 / 18 days",
    summary:
      "US Amazon lighting requires FCC Part 15B SDoC ($600) plus UN38.3/MSDS air-sea battery dossier ($850) and UL2054/IEC62133 cell test report ($950). Total budget $2,400 over 18 days.",
    metrics: { cert_budget_usd: 2400, cert_days: 18, amazon_required: "FCC+UN38.3+UL2054" },
  },
  "l3-cmp-patent": {
    headline: "1 similar US design patent (US-D984122S) on round weighted base",
    summary:
      "USPTO/EUIPO screening found 1 close design patent covering cylindrical mushroom shades with circular stepped bases. Switching to a chamfered octagonal base clears infringement risk.",
    metrics: { patent_hits: 1, patent_risk: "medium (base redesign)", clear_action: "octagonal_base" },
    blockers: ["Design patent US-D984122S overlaps circular stepped base — require octagonal base tooling revision."],
  },
  "l3-cmp-eu": {
    headline: "CE EMC/LVD + RoHS + DE LUCID/WEEE · $1,150/yr",
    summary:
      "EU compliance covered by shared EMC/RoHS lab test ($750) plus Germany LUCID packaging EPR and WEEE authorized rep registration (~$400/yr).",
    metrics: { eu_cert_usd: 1150, epr_required: true },
  },
  "l3-cmp-label": {
    headline: "Origin mark + Prop65 + WEEE bin + EU Rep artwork locked",
    summary:
      "Verified mandatory 'Made in China' indelible bottom laser mark, CA Prop65 battery warning, polybag suffocation notice, and EU Responsible Person address block.",
    metrics: { mandatory_marks: 4, artwork_ready: true },
  },
  "l3-log-freight": {
    headline: "Matson DDP fast-boat $1.65/unit (16d) vs regular sea $1.08 (34d)",
    summary:
      "Carton packing 12u/ctn (11.8 kg, 0.048 CBM). Matson CLX fast-boat DDP quotes $1.65/unit door-to-FBA in 16 days; regular ocean cuts $0.57/unit for replenishment batches.",
    metrics: { matson_ddp_usd: 1.65, transit_days: 16, regular_sea_usd: 1.08 },
  },
  "l3-log-fba": {
    headline: "FBA fulfillment $5.38 + 15% referral ($6.00) + $0.32 storage",
    summary:
      "At 0.92 kg packaged weight (Large Standard tier), Amazon US FBA fulfillment is $5.38/unit, referral fee $6.00 at $39.99 retail, and avg monthly storage $0.32/unit.",
    metrics: { fba_fee_usd: 5.38, referral_usd: 6.0, storage_usd: 0.32 },
  },
  "l3-log-returns": {
    headline: "Net margin 24.6% @ 6% returns · survives +10% tariff shock at 21.8%",
    summary:
      "Landed cost $13.77/unit (FOB $9.40 + 28.9% duty $2.72 + Matson $1.65). After FBA/referral/PPC (12%) and 6% returns, net margin holds 24.6% ($9.84/unit); +10% tariff still yields 21.8%.",
    metrics: { landed_cost_usd: 13.77, net_margin_pct: 24.6, stress_margin_pct: 21.8 },
  },
  "l3-log-cashflow": {
    headline: "500-unit launch requires $11,950 upfront · payback in 11 weeks",
    summary:
      "Upfront capital: $4,700 inventory + $650 NRE + $2,400 US certs + $825 freight + $1,800 launch PPC + $1,575 buffer = $11,950. Breakeven at ~320 units (~11 weeks post-arrival).",
    metrics: { upfront_capital_usd: 11950, breakeven_units: 320, payback_weeks: 11 },
  },
  "l3-log-incoterms": {
    headline: "Use FOB Shenzhen + dedicated freight forwarder; hedge 2% FX band",
    summary:
      "Avoid factory DDP (opaque customs declaration risk). Buy on FOB Shenzhen with 0.35% marine cargo insurance and keep USD proceeds in multi-currency account for natural FX hedge.",
    metrics: { incoterm: "FOB Shenzhen", insurance_pct: 0.35, fx_buffer_pct: 2.0 },
  },
  "l2-market": {
    headline: "Target $39.99 US/EU · win via rotary dimmer + 5000mAh battery",
    summary:
      "Merged 6 isolated market studies: Amazon US median sits at $38.50 with fragmented top sellers. Fixing touch-switch failure (34% of 1–3★ complaints) via rotary dimmer and USB-C-only SKU creates a clean $39.99 entry wedge.",
    metrics: { retail_usd: 39.99, launch_ppc_usd: 1800, primary_channel: "Amazon US -> DE" },
  },
  "l2-supply": {
    headline: "Zhongshan OEM ready · $9.40 FOB @ 500u · 29d sample-to-ship",
    summary:
      "Merged 6 isolated sourcing reports: 4 ISO9001 factories vetted, BOM verified at $8.10, starter FOB locked at $9.40 (MOQ 500, $650 NRE for octagonal base). Enforce 30/70 terms gated by AQL 2.5 3rd-party QC.",
    metrics: { fob_usd: 9.4, moq: 500, lead_time_days: 29, nre_usd: 650 },
  },
  "l2-compliance": {
    headline: "HS 9405.21 (28.9% US duty) · $2,400 US certs · octagonal base clears IP",
    summary:
      "Merged 5 isolated compliance checks: US HTS 9405.21 carries 28.9% duty (incl. Sec 301). Mandatory FCC-SDOC + UN38.3 + UL2054 budget is $2,400 (18 days). Patent US-D984122S hits round bases — octagonal redesign required before mold sign-off.",
    metrics: { hs_code: "9405.21.00", us_total_duty_pct: 28.9, cert_budget_usd: 2400, patent_risk: "medium (base redesign)" },
    blockers: ["Confirm octagonal base redesign (clears US-D984122S) and accept 28.9% US tariff before escalating to Director."],
  },
  "l2-logistics": {
    headline: "Landed $13.77 · 24.6% net margin · $11,950 initial batch capital",
    summary:
      "Merged 5 isolated logistics & finance models: Matson DDP ($1.65/u, 16d) yields $13.77 landed cost and 24.6% net margin ($9.84/u) at $39.99 retail. Stress-tested to 21.8% under +10% tariff shock; 500-unit launch needs $11,950.",
    metrics: { landed_cost_usd: 13.77, net_margin_pct: 24.6, upfront_capital_usd: 11950, payback_weeks: 11 },
  },
  "l1-director": {
    headline: "GO (conditional on octagonal base) · 24.6% net margin · $11.95k cap",
    summary:
      "All 4 department envelopes reconciled with zero lateral drift: $9.40 FOB + 28.9% tariff + $1.65 Matson delivers $13.77 landed cost against $39.99 retail (24.6% net margin). Compliance gate cleared with octagonal base revision and $2,400 US cert budget.",
    metrics: { recommendation: "GO", landed_usd: 13.77, retail_usd: 39.99, net_margin_pct: 24.6, budget_usd: 11950 },
  },
  "l0-apex": {
    headline: "APPROVED LAUNCH DOSSIER · 500u Pilot · Est. $4,920 Net Profit/Batch",
    summary:
      "Final Go decision for initial 500-unit US launch (EU Phase 2 via USB-C shared SKU). Capital required: $11,950 (payback ~11 weeks). Execution sequence: (1) Lock octagonal-base CAD & $650 NRE, (2) Run 18-day FCC/UN38.3/UL2054 lab suite in parallel with 22-day production, (3) Enforce AQL 2.5 pre-shipment QC, (4) Ship Matson DDP ($1.65/u) and deploy $1,800 launch PPC.",
    metrics: { verdict: "GO — 500u Pilot", upfront_usd: 11950, unit_net_usd: 9.84, batch_profit_usd: 4920, lateral_crosstalk: 0 },
    artifacts: ["apex-export-launch-dossier.md"],
    confidence: 0.91,
  },
};

const AUDIT_PRESETS: Record<string, MockPreset> = {
  "l3-sec-secrets": {
    headline: "0 hardcoded keys · .gitignore blocks .env and SQLite DBs",
    summary: "Pattern scan across src/, ui/, and blueprints/ found zero API keys, credentials, or personal machine paths.",
    metrics: { leaks_found: 0, gitignore_ok: true },
  },
  "l3-sec-deps": {
    headline: "2 tiny runtime deps (zod, yaml) · 0 critical CVEs",
    summary: "Runtime dependency tree is minimal (only zod + yaml); built-in node:sqlite eliminates native C++ binary attack surface.",
    metrics: { runtime_deps: 2, critical_cves: 0 },
  },
  "l3-sec-auth": {
    headline: "Zod validates all REST payloads & UpwardEnvelopes",
    summary: "Blueprint schemas, node IDs, and API inputs enforce strict regex and bounds; Codex CLI driver uses execFile without shell interpolation.",
    metrics: { schema_validated: true, shell_injection_risk: "none" },
  },
  "l3-sec-sandbox": {
    headline: "Binds 127.0.0.1 by default · zero public exposure",
    summary: "HTTP Watchtower defaults strictly to loopback 127.0.0.1 and rejects cross-origin mutating requests.",
    metrics: { default_bind: "127.0.0.1", lateral_isolation: "enforced" },
  },
  "l2-security": {
    headline: "Security posture clean · verify Codex CLI invocation gate",
    summary: "All 4 security leaf checks passed: 0 leaked secrets, 2 runtime deps, strict Zod boundaries, and loopback-only binding. Gate paused for human sign-off before release verdict.",
    metrics: { p0_issues: 0, runtime_deps: 2, bind_host: "127.0.0.1" },
    blockers: ["Operator sign-off required on Codex CLI subprocess execution policy before v1.0 tag."],
  },
  "l2-architecture": {
    headline: "Clean Core / Drivers / Storage / UI boundaries · 0 cycles",
    summary: "Strict unidirectional imports confirmed across core scheduler, pluggable drivers, SQLite store, and React UI with full TypeScript strict mode.",
    metrics: { circular_deps: 0, ts_strict: true },
  },
  "l2-reliability": {
    headline: "WAL SQLite recovery + deterministic invariant test suite",
    summary: "Scheduler preserves sibling branches during surgical re-runs and recovers run state across restarts; cross-OS CI matrix verified.",
    metrics: { wal_mode: true, surgical_rerun: true },
  },
  "l2-dx": {
    headline: "5-second zero-key demo · bilingual README + MIT OSS kit",
    summary: "Cold-start mock demo launches in under 5s without API keys; README includes architecture diagram, MCP setup, and MIT license.",
    metrics: { demo_seconds: 5, license: "MIT" },
  },
  "l1-principal": {
    headline: "4/4 tracks green · ready for v0.1.0 public release tag",
    summary: "Consolidated Security, Architecture, Reliability, and DX envelopes: zero P0 blockers, strict single-upward invariant verified by tests.",
    metrics: { tracks_passed: "4/4", p0_blockers: 0 },
  },
  "l0-audit-apex": {
    headline: "RELEASE READY (v0.1.0) · 0 P0 / 0 P1 blockers",
    summary: "Repository meets open-source production bar: strict lateral isolation tested, minimal runtime deps, zero-key demo verified, and cross-platform CI green.",
    metrics: { verdict: "SHIP v0.1.0", p0: 0, p1: 0, confidence: 0.94 },
  },
};

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class MockDriver implements AgentDriver {
  readonly name = "mock";
  readonly defaultModel = "pyradesk-sim-v1";
  private readonly minDelayMs: number;
  private readonly maxDelayMs: number;

  constructor(opts?: { minDelayMs?: number; maxDelayMs?: number }) {
    this.minDelayMs = opts?.minDelayMs ?? 180;
    this.maxDelayMs = opts?.maxDelayMs ?? 520;
  }

  async execute(input: DriverInput, signal?: AbortSignal): Promise<DriverOutput> {
    const start = Date.now();
    const span = Math.max(0, this.maxDelayMs - this.minDelayMs);
    const delay = this.minDelayMs + Math.floor(Math.random() * (span + 1));
    if (delay > 0) {
      await sleep(delay, signal);
    }

    const preset =
      (input.blueprintId === "global-trade-launch" ? TRADE_PRESETS[input.node.id] : undefined) ??
      (input.blueprintId === "repo-architecture-audit" ? AUDIT_PRESETS[input.node.id] : undefined);

    const feedbackNote = input.operatorFeedback
      ? ` [Revised per operator instruction: "${input.operatorFeedback}"]`
      : "";

    const childMetricsCount = input.childEnvelopes.length;
    const headline = preset
      ? preset.headline
      : childMetricsCount > 0
        ? `Synthesized ${childMetricsCount} upward envelopes for ${input.node.title}`
        : `Completed isolated analysis for ${input.node.title}`;

    const summary = preset
      ? `${preset.summary}${feedbackNote}`
      : childMetricsCount > 0
        ? `Merged ${childMetricsCount} verified child envelopes strictly bottom-up for "${input.goal}". Key child highlights: ${input.childEnvelopes
            .slice(0, 3)
            .map((c) => `${c.nodeId} (${c.headline})`)
            .join("; ")}.${feedbackNote}`
        : `Executed atomic task "${input.node.title}" for goal "${input.goal}" in an isolated worker context with zero lateral messages.${feedbackNote}`;

    const metrics: Record<string, string | number | boolean> = preset
      ? { ...preset.metrics }
      : {
          tier: `L${input.node.tier}`,
          children_merged: childMetricsCount,
          revised: Boolean(input.operatorFeedback),
        };

    if (input.operatorFeedback) {
      metrics.operator_revision = true;
    }

    const promptTokens = 280 + childMetricsCount * 110 + (input.operatorFeedback ? 60 : 0);
    const completionTokens = 140 + Math.min(220, Math.floor(summary.length / 2));
    const totalTokens = promptTokens + completionTokens;
    const costUsd = Number(((totalTokens / 1_000_000) * 1.5).toFixed(5));

    return {
      envelope: {
        headline: headline.slice(0, 120),
        summary,
        metrics,
        data: {
          goal: input.goal,
          childIdsMerged: input.childEnvelopes.map((c) => c.nodeId),
          operatorFeedbackApplied: input.operatorFeedback,
        },
        artifacts: preset?.artifacts ?? [],
        blockers: input.operatorFeedback ? [] : (preset?.blockers ?? []),
        confidence: preset?.confidence ?? (childMetricsCount > 0 ? 0.9 : 0.86),
      },
      usage: {
        promptTokens,
        completionTokens,
        totalTokens,
        costUsd,
        durationMs: Math.max(1, Date.now() - start),
      },
    };
  }
}
