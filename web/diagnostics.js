export function intervalStats(values) {
  const sorted = [...values]
    .filter((value) => Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b);
  if (!sorted.length) return null;
  const at = (q) =>
    sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
  const median = at(0.5);
  const deviations = sorted
    .map((value) => Math.abs(value - median))
    .sort((a, b) => a - b);
  const mad =
    deviations[Math.min(deviations.length - 1, Math.floor((deviations.length - 1) * 0.5))];
  return {
    count: sorted.length,
    min: sorted[0],
    median,
    p95: at(0.95),
    p99: at(0.99),
    max: sorted[sorted.length - 1],
    mad,
  };
}

export function maskIdentifier(value) {
  if (!value) return null;
  return String(value)
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      "[id]",
    )
    .replace(/\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi, "[mac]")
    .replace(/\b[0-9a-f]{12,}\b/gi, "[id]")
    .replace(/\b\d{10,}\b/g, "[id]");
}
