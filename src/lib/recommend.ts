import type { ModelLibraryEntry } from "../types/models";

/** Largest coding model that fits. Falls back to any coder in the catalog. */
export function pickCodingModel(
  entries: ModelLibraryEntry[],
): ModelLibraryEntry | null {
  const coders = entries.filter((e) => e.model.id.includes("coder"));
  if (coders.length === 0) return null;
  const well = coders.filter((e) => e.fit === "runsWell");
  const pool =
    well.length > 0
      ? well
      : coders.filter((e) => e.fit !== "notRecommended");
  const list = pool.length > 0 ? pool : coders;
  return [...list].sort((a, b) => b.model.paramsB - a.model.paramsB)[0];
}

/** Pick one starter model that fits this machine (smallest that "runs well"). */
export function pickRecommendedModel(
  entries: ModelLibraryEntry[],
): ModelLibraryEntry | null {
  if (entries.length === 0) return null;
  const well = entries.filter((e) => e.fit === "runsWell");
  const pool =
    well.length > 0
      ? well
      : entries.filter((e) => e.fit === "mightBeSlow");
  const candidates = pool.length > 0 ? pool : entries;
  return [...candidates].sort((a, b) => {
    if (a.model.paramsB !== b.model.paramsB) {
      return a.model.paramsB - b.model.paramsB;
    }
    return a.model.sizeBytes - b.model.sizeBytes;
  })[0];
}
