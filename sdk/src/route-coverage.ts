import { bundleSchema, type DeploymentBundle } from "./model.js";

export interface PublicEvidenceRow {
  epoch: string;
  guard: string;
  guardWasmHash?: string;
  profileHash: string;
  networkPassphrase?: string;
  vault?: string;
  settlement?: string;
  txHash?: string;
  ledger?: number;
}

export interface PublicEvidenceInput {
  operations?: Record<
    string,
    { hash: string; ledger?: number; returnValue?: string }
  >;
  bundles?: unknown[];
  rows?: PublicEvidenceRow[];
}

export interface RouteCoverageReport {
  mode: "fixture_comparison";
  submitted: false;
  ok: boolean;
  enabledRouteCount: number;
  coveredRoutes: string[];
  missingRoutes: {
    epoch: string;
    guard: string;
    profileHash: string;
    reason: "missing_public_evidence_row";
  }[];
  mismatchedRoutes: {
    epoch: string;
    reason: "unrecognized_public_evidence_row";
    mismatches: string[];
  }[];
}

function normalizeEvidenceRows(
  input: PublicEvidenceInput | PublicEvidenceRow[],
): PublicEvidenceRow[] {
  if (Array.isArray(input)) return input;
  const rows: PublicEvidenceRow[] = [];
  if (Array.isArray(input.rows)) {
    rows.push(...input.rows);
  }
  if (Array.isArray(input.bundles)) {
    for (const raw of input.bundles) {
      const parsed = bundleSchema.safeParse(raw);
      if (parsed.success) {
        const b = parsed.data;
        rows.push({
          epoch: b.epoch,
          guard: b.guard,
          guardWasmHash: b.guardWasmHash,
          profileHash: b.profileHash,
          networkPassphrase: b.networkPassphrase,
          vault: b.profile.vault.address,
          settlement: b.profile.settlement,
        });
      } else if (raw && typeof raw === "object" && "epoch" in raw) {
        rows.push(raw as PublicEvidenceRow);
      }
    }
  }
  return rows;
}

/**
 * Compare enabled routes against public evidence rows without submitting any
 * transactions. Reports missing coverage and identity mismatches.
 */
export function compareRouteCoverage(
  routes: DeploymentBundle[],
  evidence: PublicEvidenceInput | PublicEvidenceRow[],
): RouteCoverageReport {
  const enabledRoutes = routes.filter((b) => b.enabled);
  const rows = normalizeEvidenceRows(evidence);
  const byEpoch = new Map<string, PublicEvidenceRow[]>();
  for (const row of rows) {
    const list = byEpoch.get(row.epoch) ?? [];
    list.push(row);
    byEpoch.set(row.epoch, list);
  }

  const coveredRoutes: string[] = [];
  const missingRoutes: RouteCoverageReport["missingRoutes"] = [];
  const mismatchedRoutes: RouteCoverageReport["mismatchedRoutes"] = [];

  for (const route of enabledRoutes) {
    const candidates = byEpoch.get(route.epoch);
    if (!candidates || candidates.length === 0) {
      missingRoutes.push({
        epoch: route.epoch,
        guard: route.guard,
        profileHash: route.profileHash,
        reason: "missing_public_evidence_row",
      });
      continue;
    }

    let matched = false;
    let bestMismatches: string[] = [];
    for (const row of candidates) {
      const mismatches: string[] = [];
      if (row.guard !== route.guard) mismatches.push("guard");
      if (row.profileHash !== route.profileHash) mismatches.push("profileHash");
      if (row.guardWasmHash !== undefined && row.guardWasmHash !== route.guardWasmHash)
        mismatches.push("guardWasmHash");
      if (
        row.networkPassphrase !== undefined &&
        row.networkPassphrase !== route.networkPassphrase
      )
        mismatches.push("networkPassphrase");
      if (row.vault !== undefined && row.vault !== route.profile.vault.address)
        mismatches.push("vault");
      if (row.settlement !== undefined && row.settlement !== route.profile.settlement)
        mismatches.push("settlement");

      if (mismatches.length === 0) {
        matched = true;
        break;
      }
      if (bestMismatches.length === 0 || mismatches.length < bestMismatches.length) {
        bestMismatches = mismatches;
      }
    }

    if (matched) {
      coveredRoutes.push(route.epoch);
    } else {
      mismatchedRoutes.push({
        epoch: route.epoch,
        reason: "unrecognized_public_evidence_row",
        mismatches: bestMismatches,
      });
    }
  }

  return {
    mode: "fixture_comparison",
    submitted: false,
    ok: missingRoutes.length === 0 && mismatchedRoutes.length === 0,
    enabledRouteCount: enabledRoutes.length,
    coveredRoutes,
    missingRoutes,
    mismatchedRoutes,
  };
}
