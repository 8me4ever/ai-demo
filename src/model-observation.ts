type Visibility = "full" | "partial" | "none";

export type Observation = {
  itemId: string;
  observedValue: string;
  quantity: number | null;
  unit: string | null;
  visibility: Visibility;
  occluded: boolean;
  score: number;
};

function observationText(value:unknown, limit:number): value is string {
  return typeof value==="string" && !!value.trim() && value.length<=limit &&
    value.isWellFormed() && !/[\u0000-\u001f\u007f]/.test(value);
}

export function parseObservation(raw: unknown, itemId: string, maxScore: number): Observation | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  if (data.itemId !== itemId || !observationText(data.observedValue,160) ||
      (data.visibility !== "full" && data.visibility !== "partial" && data.visibility !== "none") ||
      typeof data.occluded !== "boolean" || (data.visibility === "full" && data.occluded) ||
      typeof data.score !== "number" || !Number.isInteger(data.score) || data.score < 0 || data.score > maxScore) {
    return null;
  }
  const quantity = data.quantity;
  const unit = data.unit;
  const unknownQuantity = quantity === null && unit === null;
  if (!unknownQuantity && (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 0 || quantity > 10_000 ||
      !observationText(unit,20))) return null;
  if (data.visibility === "none" && !unknownQuantity) return null;
  return {
    itemId, observedValue: data.observedValue, quantity: quantity as number | null, unit: unit as string | null,
    visibility: data.visibility, occluded: data.occluded, score: data.score,
  };
}
