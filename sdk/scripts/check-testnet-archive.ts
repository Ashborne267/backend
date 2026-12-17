import { readFile } from "node:fs/promises";
import { bundleSchema, decodeReceipt, rpc } from "../src/index.js";
import {
  evaluateArchiveObservation,
  publishArchiveEvidence,
  type ArchiveObservationSample,
  type ArchiveProviderStatus,
} from "../src/archive-observation.js";

const HORIZON_PROVIDER = "horizon-testnet.stellar.org";

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const fixturePath = argValue("--fixture");
const outPath = argValue("--out");

if (fixturePath) {
  const sample = JSON.parse(
    await readFile(fixturePath, "utf8"),
  ) as ArchiveObservationSample;
  const report = evaluateArchiveObservation(sample);
  console.log(JSON.stringify(report, null, 2));
  if (outPath) {
    await publishArchiveEvidence(outPath, report);
  }
  if (report.outcome !== "confirmed_archival_evidence") {
    console.error(
      `INCONCLUSIVE archive observation (${report.inconclusiveReason}); refusing to publish confirmed archival evidence.`,
    );
    process.exitCode = 1;
  } else {
    console.log(
      "PASS confirmed archival evidence",
      report.hash,
      report.observation?.ledger ?? "",
    );
  }
} else {
  const b = bundleSchema.parse(
    JSON.parse(
      await readFile(
        new URL("../deployments/index.json", import.meta.url),
        "utf8",
      ),
    )[0],
  );
  const s = new rpc.Server("https://soroban-testnet.stellar.org", {
    timeout: 12000,
  });

  let first: { hash: string; ledger: number; created_at: string } | undefined;
  let horizonReachable = true;
  let providerError: string | undefined;
  try {
    const res = await fetch(
      `https://${HORIZON_PROVIDER}/transactions?order=asc&limit=1`,
      { signal: AbortSignal.timeout(20000) },
    );
    if (!res.ok) {
      horizonReachable = false;
      providerError = `HTTP ${res.status}`;
    } else {
      const records = (await res.json()) as {
        _embedded: {
          records: { hash: string; ledger: number; created_at: string }[];
        };
      };
      first = records._embedded.records[0];
    }
  } catch (err) {
    horizonReachable = false;
    providerError = err instanceof Error ? err.message : String(err);
  }

  if (!horizonReachable || !first) {
    const report = evaluateArchiveObservation({
      network: b.networkPassphrase,
      hash: first?.hash ?? "0".repeat(64),
      rpcStatus: "SKIPPED",
      provider: HORIZON_PROVIDER,
      providerStatus: horizonReachable ? "absent" : "unreachable",
      providerError,
    });
    console.log(JSON.stringify(report, null, 2));
    throw Error(
      `InconclusiveArchiveObservation:${report.inconclusiveReason}`,
    );
  }

  let rpcStatus = "UNREACHABLE";
  let providerStatus: ArchiveProviderStatus = "unreachable";
  let observation;
  try {
    const rpcResult = await s.getTransaction(first.hash);
    rpcStatus = rpcResult.status;
    if (rpcResult.status === "NOT_FOUND") {
      try {
        const probe = await fetch(
          `https://${HORIZON_PROVIDER}/transactions/${first.hash}`,
          { signal: AbortSignal.timeout(8000) },
        );
        if (probe.status === 404) {
          providerStatus = "absent";
        } else if (!probe.ok) {
          providerStatus = "unreachable";
          providerError = `HTTP ${probe.status}`;
        } else {
          providerStatus = "found";
          observation = await decodeReceipt(s, b, first.hash);
        }
      } catch (err) {
        providerStatus = "unreachable";
        providerError = err instanceof Error ? err.message : String(err);
      }
    } else {
      providerStatus = "found";
    }
  } catch (err) {
    rpcStatus = "UNREACHABLE";
    providerStatus = "unreachable";
    providerError = err instanceof Error ? err.message : String(err);
  }

  const report = evaluateArchiveObservation({
    network: b.networkPassphrase,
    hash: first.hash,
    createdAt: first.created_at,
    rpcStatus,
    provider: HORIZON_PROVIDER,
    providerStatus,
    providerError,
    observation,
  });

  if (report.outcome !== "confirmed_archival_evidence") {
    console.log(JSON.stringify(report, null, 2));
    throw Error(
      `InconclusiveArchiveObservation:${report.inconclusiveReason}`,
    );
  }

  const destination =
    outPath ??
    new URL(
      "../../../contracts/evidence/archive-observation.json",
      import.meta.url,
    );
  await publishArchiveEvidence(destination, report);
  console.log(
    "PASS actual historical transaction recovered beyond RPC retention",
    first.hash,
    report.observation?.ledger,
  );
}
