export class ReadinessTimeout extends Error {}

/** Await a database readiness probe, reporting elapsed time until it settles. */
export async function waitForReady(
  probe: () => Promise<unknown>,
  {
    timeoutMs = 60_000,
    intervalMs = 5_000,
    report = (line: string) => console.log(line),
  } = {},
): Promise<void> {
  const started = Date.now();
  const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
  const progress = setInterval(
    () => report(`Waiting for PostgreSQL: ${elapsed()} elapsed`),
    intervalMs,
  );
  let deadline: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      probe(),
      new Promise((_, reject) => {
        deadline = setTimeout(
          () => reject(new ReadinessTimeout("PostgreSQL readiness timed out")),
          timeoutMs,
        );
      }),
    ]);
    report(`PostgreSQL ready after ${elapsed()}`);
  } catch (error) {
    report(`PostgreSQL not ready after ${elapsed()}`);
    throw error;
  } finally {
    clearInterval(progress);
    clearTimeout(deadline);
  }
}
