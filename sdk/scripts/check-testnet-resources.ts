/** Measures a committed two asset / two swap invocation against current protocol limits. */
import { readFile, writeFile } from "node:fs/promises";
import { rpc, xdr, scValToNative, Transaction } from "@stellar/stellar-sdk";
import { bundleSchema, txV1 } from "../src/index.js";
import {
  assertRouteHeadroom,
  extractProtocolLimits,
  extractResourceUsage,
  formatRouteHeadroomSummary,
  summarizeRouteHeadroom,
} from "../src/resource-headroom.js";
const b = bundleSchema.parse(
    JSON.parse(
      await readFile(
        new URL("../deployments/index.json", import.meta.url),
        "utf8",
      ),
    )[0],
  ),
  s = new rpc.Server("https://soroban-testnet.stellar.org", { timeout: 12000 }),
  journey = JSON.parse(
    await readFile(
      new URL(
        "../../../contracts/evidence/testnet-journey.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
const result = await s.getTransaction(journey.operations.exit.hash);
if (result.status !== "SUCCESS" || result.resultMetaXdr.type !== "v4")
  throw Error("Committed protocol 29 metadata required");
const metrics: Record<string, number> = {};
for (const event of result.resultMetaXdr.v4.diagnosticEvents) {
  if (event.event.body.type !== "v0") continue;
  const v = event.event.body.v0,
    topics = v.topics.map(scValToNative);
  if (topics[0] === "core_metrics")
    metrics[String(topics[1])] = Number(scValToNative(v.data));
}
const ids = [
  "configSettingContractComputeV0",
  "configSettingContractLedgerCostV0",
  "configSettingContractEventsV0",
  "configSettingContractBandwidthV0",
  "configSettingContractLedgerCostExtV0",
  "configSettingContractDataKeySizeBytes",
  "configSettingContractDataEntrySizeBytes",
] as const;
const keys = ids.map((id) =>
    xdr.LedgerKey.configSetting(
      new xdr.LedgerKeyConfigSetting({
        configSettingId: xdr.ConfigSettingId[id],
      }),
    ),
  ),
  entries = await s.getLedgerEntries(...keys);
const settings = Object.assign(
  {},
  ...JSON.parse(JSON.stringify(entries)).entries.map(
    (e: any) => e.val.config_setting,
  ),
);
const tx = new Transaction(result.envelopeXdr, b.networkPassphrase),
  body = txV1(tx);
if (body.ext.type !== "sorobanData") throw Error("Resources missing");
const resources = body.ext.sorobanData.resources;
const used = extractResourceUsage(
  metrics,
  resources,
  metrics.emit_event_byte! + (result.returnValue?.toXDR().length ?? 0),
  result.envelopeXdr.toXDR().length,
);
const limits = extractProtocolLimits(settings);
const summary = summarizeRouteHeadroom({
  bundle: b,
  observedLedger: result.ledger,
  settingsLedger: entries.latestLedger,
  transactionHash: journey.operations.exit.hash,
  used,
  limits,
});
assertRouteHeadroom(summary);
const evidence = {
  checkedAt: new Date().toISOString(),
  network: b.networkPassphrase,
  protocol: Number((await s.getNetwork()).protocolVersion),
  settingsLedger: summary.settingsLedger,
  transactionHash: journey.operations.exit.hash,
  transactionLedger: summary.observedLedger,
  route: summary.route,
  metrics,
  declaredResources: JSON.parse(JSON.stringify(resources)),
  settings,
  comparisons: summary.comparisons,
  minHeadroomPercent: summary.minHeadroomPercent,
  allMeasuredLimitsHaveAtLeast20PercentHeadroom:
    summary.allMeasuredLimitsHaveAtLeast20PercentHeadroom,
  scope:
    "Committed strategy free two asset direct route. Different profiles and cold archived footprints require their own measurements.",
};
await writeFile(
  new URL(
    "../../../contracts/evidence/testnet-resource-headroom.json",
    import.meta.url,
  ),
  JSON.stringify(evidence, null, 2) + "\n",
);
console.log(
  "PASS committed network metrics and current protocol limits\n" +
    formatRouteHeadroomSummary(summary),
);
