import { catalog } from "./defaults";
import {
  displayToKg,
  kgToDisplay,
  type Entities,
  type PlannedSet,
} from "./model";

const dumbbellWeightsLb = [8, 10, 12, 15, 20, 25, 30, 35, 40];
const weightTolerance = 0.000001;

export function nextDumbbellWeightKg(weightKg: number) {
  const lb = kgToDisplay(weightKg, "lb") + weightTolerance;
  const next =
    dumbbellWeightsLb.find((weight) => weight > lb) ??
    (Math.floor(lb / 5) + 1) * 5;
  return displayToKg(next, "lb");
}

export function isDumbbellWeightLb(weight: number) {
  return (
    weight === 0 ||
    dumbbellWeightsLb.includes(weight) ||
    (weight > 40 && weight % 5 === 0)
  );
}

const catalogEntry = (exercise?: Entities["exercises"]) =>
  catalog.find(
    (entry) =>
      entry.name === exercise?.name && entry.equipment === exercise.equipmentId,
  );

export function restForExercise(exercise?: Entities["exercises"]) {
  return Math.min(
    120,
    catalogEntry(exercise)?.rest ??
      exercise?.defaultRestSeconds ??
      (exercise?.category === "isolation" ? 75 : 120),
  );
}

export function progressionForExercise(
  exercise?: Entities["exercises"],
  target?: Entities["plans"]["exercises"][number],
) {
  const entry = catalogEntry(exercise);
  const isolation = exercise?.category === "isolation";
  const repMin = target?.repMin || (isolation ? 10 : 8);
  const explicitRange = target && target.repMax > target.repMin && !entry;
  return {
    repMin,
    repMax: explicitRange
      ? target.repMax
      : Math.max(repMin, entry?.repCeiling ?? (isolation ? 15 : 12)),
    incrementKg: entry ? displayToKg(entry.stepLb, "lb") : null,
  };
}

export function warmupTarget(
  first: PlannedSet,
  exercise: Entities["exercises"],
): PlannedSet {
  const workLb = kgToDisplay(first.weightKg, "lb");
  const half = workLb * 0.5;
  const inputWeight =
    exercise.measurementBasis === "dumbbellEach"
      ? half >= 40
        ? Math.round(half / 5) * 5
        : (dumbbellWeightsLb
            .filter((weight) => weight < workLb - weightTolerance)
            .sort((a, b) => Math.abs(a - half) - Math.abs(b - half))[0] ?? 0)
      : Math.floor((half + weightTolerance) / 5) * 5;
  return {
    id: crypto.randomUUID(),
    setType: "warmup",
    weightKg: displayToKg(inputWeight, "lb"),
    inputUnit: "lb",
    inputWeight,
    reps: 8,
    targetRir: null,
    isLocked: false,
  };
}
