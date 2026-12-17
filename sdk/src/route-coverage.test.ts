import { expect, it } from "vitest";
import { bundleSchema } from "./model.js";
import { compareRouteCoverage } from "./route-coverage.js";
import registry from "../deployments/index.json" with { type: "json" };

const routes = registry.slice(0, 2).map((b) => bundleSchema.parse(b));

it("reports full coverage when every enabled route has a recognized public evidence row", () => {
  const report = compareRouteCoverage(routes, {
    bundles: routes,
  });
  expect(report.mode).toBe("fixture_comparison");
  expect(report.submitted).toBe(false);
  expect(report.ok).toBe(true);
  expect(report.enabledRouteCount).toBe(2);
  expect(report.coveredRoutes).toEqual(routes.map((r) => r.epoch));
  expect(report.missingRoutes).toEqual([]);
  expect(report.mismatchedRoutes).toEqual([]);
});

it("reports missing coverage and identity mismatches without making a submission", () => {
  const [first, second] = routes;
  const report = compareRouteCoverage(routes, {
    rows: [
      {
        epoch: first!.epoch,
        guard: "C" + "A".repeat(55),
        profileHash: first!.profileHash,
      },
      // second route is intentionally omitted
    ],
  });
  expect(report.submitted).toBe(false);
  expect(report.ok).toBe(false);
  expect(report.coveredRoutes).toEqual([]);
  expect(report.mismatchedRoutes).toEqual([
    {
      epoch: first!.epoch,
      reason: "unrecognized_public_evidence_row",
      mismatches: ["guard"],
    },
  ]);
  expect(report.missingRoutes).toEqual([
    {
      epoch: second!.epoch,
      guard: second!.guard,
      profileHash: second!.profileHash,
      reason: "missing_public_evidence_row",
    },
  ]);
});
