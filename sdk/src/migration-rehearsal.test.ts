import { expect, it } from "vitest";
import {
  assertRehearsalHasNoReceipt,
  buildMigrationRehearsalOutput,
  type MigrationCliOutput,
} from "./migration-rehearsal.js";

it("describes simulated and committed stages independently for a rehearsal", () => {
  const output = buildMigrationRehearsalOutput([
    {
      label: "migration_dual_to_mkout",
      epoch: "migration-dual-to-mkout-v1",
      destination: "CDESTINATION",
      simulatedAmounts: {
        destinationShares: "1000",
        deposited: ["500"],
        converted: ["500"],
        refunds: ["0"],
      },
    },
  ]);

  expect(output.mode).toBe("rehearsal");
  expect(output.simulated.status).toBe("simulated");
  expect(output.simulated.routes).toHaveLength(1);
  expect(output.committed.status).toBe("not_submitted");
  expect(output.committed.operations).toEqual([]);
  expect(() => assertRehearsalHasNoReceipt(output)).not.toThrow();
});

it("rejects any rehearsal that labels simulated amounts as a receipt", () => {
  const badRehearsal = {
    mode: "rehearsal",
    simulated: {
      status: "simulated",
      routes: [
        {
          label: "migration_dual_to_mkout",
          epoch: "migration-dual-to-mkout-v1",
          destination: "CDESTINATION",
          receipt: {
            destinationShares: "1000",
            deposited: ["500"],
            converted: ["500"],
            refunds: ["0"],
          },
        },
      ],
    },
    committed: {
      status: "not_submitted",
      operations: [],
    },
  } as unknown as MigrationCliOutput;

  expect(() => assertRehearsalHasNoReceipt(badRehearsal)).toThrow(
    "RehearsalLabeledSimulatedAmountsAsReceipt",
  );
});
