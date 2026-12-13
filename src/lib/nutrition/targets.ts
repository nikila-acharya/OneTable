/**
 * WP-3.2 target calculator + WP-3.3 (SG03) floor guard — M3 closure (R2).
 *
 * The planner previously invented energy targets with a made-up "simplified
 * Harris-Benedict" (base BMR 1200/1500 × PAL) that no PRD rule or citation
 * supports. WP-3.2 forbids exactly that: "Values are loaded from cited data
 * files, not hard-coded guesses." So:
 *
 *  - every number comes from rules/dri_targets.yaml — NASEM DRI for Energy
 *    (2023) Appendix M, U.S. normal-weight EER rows, cited rule-bound (CI
 *    source gate, PRD 6.2). Nothing here adds a clinical number.
 *  - SG02 (PRD 5.4, AC verbatim): "the target calculator raises an error if
 *    asked for a deficit for a member under 18." computeHouseholdTarget throws
 *    DeficitUnder18Error; children's targets are the maintenance/growth EER.
 *  - SG03: adults have a hard daily energy floor from rules/energy_floors.yaml
 *    (placeholder values pending Gate B). A household target below the strictest
 *    applicable adult floor is REJECTED, and while the floors are unreviewed the
 *    caller must show FLOOR_BANNER_COPY next to anything that mentions them.
 *
 * Pure and deterministic: the data files are read through the versioned rule-set
 * loaders so a plan record can name the exact rules that shaped it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parse } from "yaml";
import { RULES_DIR, floorsFromSet, loadRuleSet, type EnergyFloors } from "../rules";
import { FLOOR_BANNER_COPY } from "./floor-copy";

export { FLOOR_BANNER_COPY };

export class TargetError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "TargetError";
    this.code = code;
  }
}

/** SG02 AC: a deficit request for an under-18 member refuses outright. */
export class DeficitUnder18Error extends TargetError {
  constructor(readonly memberId: string, readonly age: number) {
    super(
      "member_deficit_under_18",
      `SG02: no calorie-deficit or weight-loss target for member ${memberId} (age ${age} is under 18); children get DRI maintenance-and-growth energy only`,
    );
    this.name = "DeficitUnder18Error";
  }
}

/** SG03: a target (or plan) below the adult energy floor is rejected. */
export class EnergyFloorError extends TargetError {
  constructor(
    readonly floorKcal: number,
    readonly proposedTarget: number,
    readonly reviewed: boolean,
  ) {
    super(
      "energy_floor",
      `SG03: household energy target ${proposedTarget} kcal/day is below the adult floor ${floorKcal} kcal/day${reviewed ? "" : ` (${FLOOR_BANNER_COPY} — placeholder in force)`}`,
    );
    this.name = "EnergyFloorError";
  }
}

export interface TargetMember {
  memberId: string;
  age: number;
  /** db member.sex values; other/unspecified take the female (conservative, lower) column. */
  sex: string;
  /** profile-level activity (firstPlan ACTIVITY_MAP output). */
  activity: string;
}

export interface MemberEnergyTarget {
  memberId: string;
  kcal: number;
  band: string;
  pal: string;
  isChild: boolean;
}

export interface HouseholdTarget {
  targetKcal: number;
  perMember: MemberEnergyTarget[];
  /** strictest applicable adult floor (max), or null when no adults / no floors. */
  floorKcal: number | null;
  /** false => FLOOR_BANNER_COPY must accompany any floor mention (Gate B pending). */
  floorsReviewed: boolean;
}

interface DriBandRow {
  sex: string;
  age_min: number;
  age_max: number;
  inactive: number;
  low_active: number;
  active: number;
  very_active: number;
}

interface DriData {
  source: { name: string; url: string };
  pal_mapping: Record<string, string>;
  bands: DriBandRow[];
}

export const DRI_TARGETS_FILE = path.join(RULES_DIR, "dri_targets.yaml");

let cached: { file: string; data: DriData } | null = null;

/** Read the cited DRI table. Fail-closed, like every other rule path: a
 * missing file or a band without a source is a config bug, not a fallback. */
export function loadDriTargets(file: string = DRI_TARGETS_FILE): DriData {
  if (cached && cached.file === file) return cached.data;
  if (!fs.existsSync(file)) {
    throw new TargetError("dri_data_missing", `WP-3.2 refuses to guess: ${file} is absent (targets must come from the cited data file)`);
  }
  const doc = parse(fs.readFileSync(file, "utf8")) as { dri_targets?: DriData };
  const data = doc?.dri_targets;
  if (!data || !Array.isArray(data.bands) || !data.bands.length) {
    throw new TargetError("dri_data_invalid", `${file}: no dri_targets.bands table`);
  }
  if (!data.source?.name || !/^https?:\/\//.test(data.source?.url ?? "")) {
    throw new TargetError("dri_data_invalid", `${file}: the DRI table lost its citation — uncited clinical numbers are banned (PRD 6.2)`);
  }
  for (const b of data.bands) {
    for (const col of ["inactive", "low_active", "active", "very_active"] as const) {
      if (typeof b[col] !== "number" || b[col] <= 0) {
        throw new TargetError("dri_data_invalid", `${file}: band ${b.sex} ${b.age_min}-${b.age_max} has no positive ${col} value`);
      }
    }
  }
  cached = { file, data };
  return data;
}

/** Test seam / hot-reload safety: drop the memoized DRI table. */
export function resetDriTargetsCache(): void {
  cached = null;
}

function palColumn(activity: string, data: DriData): "inactive" | "low_active" | "active" | "very_active" {
  // Fail closed: an unmapped activity is a data bug (a new enum value without
  // a YAML decision), not something to silently average away.
  const col = data.pal_mapping[activity];
  if (col === "inactive" || col === "low_active" || col === "active" || col === "very_active") return col;
  throw new TargetError("pal_unmapped", `activity "${activity}" has no pal_mapping entry in ${DRI_TARGETS_FILE}`);
}

/**
 * One member's general energy target (maintenance; children maintenance+growth).
 * Sex other/unspecified -> female column: the report publishes no mixed column
 * and the lower value is the conservative choice for a TARGET (PRD 5.1's
 * "more conservative value" fallback).
 */
export function computeMemberTarget(member: TargetMember, data: DriData = loadDriTargets()): MemberEnergyTarget {
  if (!Number.isFinite(member.age) || member.age < 0 || member.age > 200) {
    throw new TargetError("age_invalid", `member ${member.memberId}: unusable age ${member.age}`);
  }
  const sex = member.sex === "male" ? "male" : "female";
  const col = palColumn(member.activity, data);
  const band = data.bands.find((b) => b.sex === sex && member.age >= b.age_min && member.age <= b.age_max);
  if (!band) throw new TargetError("band_missing", `member ${member.memberId}: no DRI band for sex=${sex} age=${member.age}`);
  return {
    memberId: member.memberId,
    kcal: Math.round(band[col]),
    band: `${band.age_min}-${band.age_max}`,
    pal: col,
    isChild: member.age < 18,
  };
}

export interface HouseholdTargetOptions {
  /** Absolute kcal deficit to apply (weight-loss flows are out of MVP scope;
   * any positive value for a household containing an under-18 member throws —
   * that IS the SG02 acceptance criterion). */
  deficitKcal?: number;
  floors?: EnergyFloors | null;
}

/**
 * The household's shared daily target: the mean of member EERs, with SG02 and
 * SG03 enforced on top. `floors` normally comes from floorsFromSet(loadRuleSet())
 * so the plan record's rule-set version also covers the floor values.
 */
export function computeHouseholdTarget(members: TargetMember[], opts: HouseholdTargetOptions = {}): HouseholdTarget {
  if (!members.length) throw new TargetError("no_members", "energy target needs at least one member");
  const deficit = Math.max(0, Math.round(opts.deficitKcal ?? 0));
  if (deficit > 0) {
    const child = members.find((m) => m.age < 18);
    if (child) throw new DeficitUnder18Error(child.memberId, child.age);
  }
  const data = loadDriTargets();
  const perMember = members.map((m) => computeMemberTarget(m, data));
  const mean = Math.round(perMember.reduce((s, t) => s + t.kcal, 0) / perMember.length) - deficit;

  const floors = opts.floors === undefined ? floorsFromSetFloorFallback() : opts.floors;
  let floorKcal: number | null = null;
  if (floors) {
    const adults = members.filter((m) => m.age >= 19);
    if (adults.length) {
      // The family eats ONE shared plate model, so the household must clear the
      // STRICTEST adult floor present ([Proposed aggregation — Gate B row]).
      floorKcal = Math.max(...adults.map((a) => (a.sex === "male" ? floors.male : floors.female)));
    }
  }
  if (floorKcal !== null && mean < floorKcal) {
    throw new EnergyFloorError(floorKcal, mean, floors!.reviewed);
  }
  return { targetKcal: mean, perMember, floorKcal, floorsReviewed: floors ? floors.reviewed : true };
}

/** Called when the caller passed no explicit floors: read the live rule set,
 * so the floor values in force share the plan's rule-set version. */
function floorsFromSetFloorFallback(): EnergyFloors | null {
  return floorsFromSet(loadRuleSet());
}
