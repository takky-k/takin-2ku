import {
  isDumbbellWeightLb,
  restForExercise,
  warmupTarget,
} from "./workout-policy";
import { validatedSet } from "./set-values";
import {
  commitBodyWeightDraft,
  clearBodyWeightDraft,
} from "./body-weight-draft";
import { type AppDB, meta, save, revised, deleteSession } from "./db";
import {
  type Entities,
  type PlannedSet,
  kgToDisplay,
  localDate,
  round,
} from "./model";

import { restorePendingSetInputs } from "./set-inputs";
import { remove } from "./db";
export async function discardWorkout(db: AppDB, id: string) {
  const rows = await db.transaction(
    "rw",
    [db.sessions, db.sets, db.wellness, db.recommendations, db.queue],
    async () => {
      const session = await db.sessions.get(id);
      if (!session || session.deletedAt) return [];
      if (session.status === "finished")
        throw Error("完了済みの記録は履歴から削除してください。");
      const rows = await db.sets.where("sessionId").equals(id).toArray();
      await deleteSession(db, id);
      for (const rec of await db.recommendations
        .filter((r) => r.sessionId === id && !r.deletedAt)
        .toArray())
        await remove(db, "recommendations", rec);
      for (const log of await db.wellness
        .where("dateLocal")
        .equals(localDate())
        .filter(
          (w) =>
            !w.deletedAt &&
            w.sessionId === null &&
            w.plannedPlanId === session.planId,
        )
        .toArray())
        await save(db, "wellness", revised({ ...log, plannedPlanId: null }));
      return rows;
    },
  );
  clearBodyWeightDraft(db, id);
  try {
    localStorage.removeItem("takin-rest-" + id);
    for (const row of rows)
      for (const key of [
        `takin-pending-set:${db.name}:${row.id}`,
        `takin-sheet-draft-${db.name}-${row.id}`,
        `takin-table-draft-${db.name}-${row.id}-kg`,
        `takin-table-draft-${db.name}-${row.id}-lb`,
      ])
        localStorage.removeItem(key);
  } catch {
    /* Deleted rows cannot be restored by the pending-input journal. */
  }
}
export async function skipExerciseToday(
  db: AppDB,
  sessionId: string,
  exerciseId: string,
) {
  await db.transaction("rw", [db.sessions, db.sets, db.queue], async () => {
    const session = await db.sessions.get(sessionId);
    if (!session || session.deletedAt) throw Error("記録がありません");
    for (const row of await db.sets
      .where("sessionId")
      .equals(sessionId)
      .filter((r) => r.exerciseId === exerciseId && !r.deletedAt)
      .toArray())
      await remove(db, "sets", row);
    await save(
      db,
      "sessions",
      revised({
        ...session,
        exercises: session.exercises.filter((e) => e.exerciseId !== exerciseId),
      }),
    );
  });
}
export function targets(
  t: Entities["plans"]["exercises"][number],
  unit: "kg" | "lb" = "kg",
): PlannedSet[] {
  return (
    t.plannedSets ??
    Array.from({ length: t.targetSets }, () => ({
      id: crypto.randomUUID(),
      weightKg: t.plannedWeightKg,
      inputUnit: unit,
      inputWeight: kgToDisplay(t.plannedWeightKg, unit),
      reps: t.repMin,
      targetRir: t.targetRir,
      setType: "normal",
      isLocked: false,
    }))
  );
}
export async function startWorkout(
  db: AppDB,
  plan: Entities["plans"],
  unit: "kg" | "lb",
) {
  return db.transaction(
    "rw",
    [db.sessions, db.sets, db.exercises, db.queue],
    async () => {
      const active = await db.sessions
        .where("status")
        .equals("active")
        .filter((s) => !s.deletedAt)
        .first();
      if (active?.planId === plan.id && sessionDay(active) === localDate())
        return active.id;
      if (active)
        await save(db, "sessions", revised({ ...active, status: "paused" }));
      const paused = await db.sessions
        .where("status")
        .equals("paused")
        .filter(
          (s) =>
            !s.deletedAt &&
            s.planId === plan.id &&
            sessionDay(s) === localDate(),
        )
        .first();
      if (paused) {
        await save(db, "sessions", revised({ ...paused, status: "active" }));
        return paused.id;
      }
      const exercises = await db.exercises.toArray();
      const session: Entities["sessions"] = {
        ...meta(),
        name: plan.name,
        planId: plan.id,
        startedAt: new Date().toISOString(),
        endedAt: null,
        status: "active",
        notes: "",
        generalNotes: plan.generalNotes,
        slotLabel: plan.catalogKey ?? plan.dayLabel,
        performedDateLocal: localDate(),
        timePrecision: "timestamp",
        exercises: plan.exercises.map((t) => {
          const e = exercises.find(
            (e) => e.id === t.exerciseId && !e.deletedAt,
          );
          if (!e)
            throw Error("種目が見つかりません。メニューを編集してください。");
          return {
            exerciseId: e.id,
            name: e.name,
            muscle: e.muscle,
            equipmentId: e.equipmentId,
            notes: "",
            evergreenNotes: e.evergreenNotes ?? e.notes,
            measurementBasis: e.measurementBasis,
          };
        }),
      };
      await save(db, "sessions", session);
      const warmedMuscles = new Set<string>();
      const pastSessions = await db.sessions.toArray();
      const pastSets = await db.sets.toArray();
      for (const t of plan.exercises) {
        const exercise = exercises.find((e) => e.id === t.exerciseId)!;
        const work = targets(t, unit).filter((set) => set.setType !== "warmup");
        const first = work[0];
        const muscle = exercise.muscle
          .trim()
          .normalize("NFKC")
          .replace(/\s*\([^)]*\)$/, "");
        const planned = work.map((target, ordinal) => ({ target, ordinal }));
        if (first && !warmedMuscles.has(muscle)) {
          warmedMuscles.add(muscle);
          const previousWork = comparison(
            pastSessions,
            pastSets,
            exercise.id,
            exercise.equipmentId,
            new Date(session.startedAt),
            session.id,
          ).previousSets.find(
            (set) => set.ordinal === 0 && set.setType === first.setType,
          );
          const workWeightKg = Math.min(
            first.weightKg,
            previousWork?.weightKg ?? first.weightKg,
          );
          const warmup = warmupTarget(
            { ...first, weightKg: workWeightKg },
            exercise,
          );
          const history = comparison(
            pastSessions,
            pastSets,
            exercise.id,
            exercise.equipmentId,
            new Date(),
            session.id,
            "warmup",
          );
          const previous = history.previousSets[0];
          const previousLb = previous
            ? kgToDisplay(previous.weightKg, "lb")
            : 0;
          const wholeDumbbell =
            exercise.measurementBasis !== "dumbbellEach" ||
            isDumbbellWeightLb(round(previousLb));
          if (
            previous &&
            previous.weightKg <= workWeightKg * 0.7 &&
            wholeDumbbell
          ) {
            warmup.weightKg = previous.weightKg;
            warmup.inputWeight = round(previousLb);
            warmup.reps = previous.reps;
          }
          planned.unshift({ target: warmup, ordinal: -1 });
        }
        for (const { ordinal, target } of planned)
          await save(db, "sets", {
            ...meta(),
            sessionId: session.id,
            exerciseId: t.exerciseId,
            equipmentId: exercise.equipmentId,
            ordinal,
            setType: target.setType,
            weightKg: target.weightKg,
            inputWeight: target.inputWeight,
            inputUnit: target.inputUnit,
            loadMode: exercise.measurementBasis,
            reps: target.reps,
            defaultReps: target.reps,
            inputState: {
              weight: String(target.inputWeight),
              reps: "",
              rir: "",
              weightTouched: false,
              repsTouched: false,
            },
            rir: null,
            rirRaw: "",
            rirConfidence: "unknown",
            targetRir: target.targetRir,
            rpe: null,
            completedAt: null,
            notes: "",
            restSeconds: restForExercise(exercise),
            isLocked: target.isLocked,
          });
      }
      return session.id;
    },
  );
}
export const sessionDay = (s: Entities["sessions"]) =>
  // A resumed workout can have been started in a previous week. Native
  // workouts belong to their completion day; date-only imports keep their
  // explicitly supplied performance date.
  s.status === "finished" && s.endedAt && s.timePrecision !== "date"
    ? localDate(new Date(s.endedAt))
    : (s.performedDateLocal ?? localDate(new Date(s.startedAt)));
export function comparison(
  sessions: Entities["sessions"][],
  sets: Entities["sets"][],
  exerciseId: string,
  equipmentId: string,
  at = new Date(),
  exclude?: string,
  kind: "work" | "warmup" = "work",
) {
  const eligible = sessions
    .filter(
      (s) =>
        s.id !== exclude &&
        !s.deletedAt &&
        s.status === "finished" &&
        sessionDay(s) <= localDate(at) &&
        sets.some(
          (r) =>
            r.sessionId === s.id &&
            r.exerciseId === exerciseId &&
            r.equipmentId === equipmentId &&
            (r.setType === "warmup") === (kind === "warmup") &&
            r.completedAt &&
            !r.deletedAt,
        ),
    )
    .sort(
      (a, b) =>
        sessionDay(b).localeCompare(sessionDay(a)) ||
        b.startedAt.localeCompare(a.startedAt),
    );
  const previous = eligible[0];
  const weekAgo = new Date(at);
  weekAgo.setDate(weekAgo.getDate() - 7);
  const sameSlot = eligible.find((s) => sessionDay(s) === localDate(weekAgo));
  return {
    previous,
    sameSlot,
    elapsedDays: previous
      ? (Date.parse(localDate(at)) - Date.parse(sessionDay(previous))) /
        86400000
      : null,
    previousSets: previous
      ? sets
          .filter(
            (r) =>
              r.sessionId === previous.id &&
              r.exerciseId === exerciseId &&
              r.equipmentId === equipmentId &&
              (r.setType === "warmup") === (kind === "warmup") &&
              r.completedAt &&
              !r.deletedAt,
          )
          .sort((a, b) => a.ordinal - b.ordinal)
      : [],
  };
}
export async function finishWorkout(
  db: AppDB,
  id: string,
  recordedDay?: string,
) {
  if (
    recordedDay &&
    (!/^\d{4}-\d{2}-\d{2}$/.test(recordedDay) || recordedDay > localDate())
  )
    throw Error("実施日を確認してください。");
  const rows = await db.sets
      .where("sessionId")
      .equals(id)
      .filter((r) => !r.deletedAt)
      .toArray(),
    unit = (await db.profiles.get("main"))?.units ?? "kg";
  for (const row of rows) {
    let raw: string | null = null;
    try {
      raw =
        localStorage.getItem(`takin-sheet-draft-${db.name}-${row.id}`) ??
        localStorage.getItem(`takin-table-draft-${db.name}-${row.id}-${unit}`);
    } catch {
      /* IndexedDB remains primary. */
    }
    if (raw)
      try {
        const cached = JSON.parse(raw);
        validatedSet(row, cached.fields ?? cached, cached.unit ?? unit);
      } catch {
        throw Error(
          `セット${row.ordinal + 1}に入力途中または不正な値があります。重量・回数・RIRを確認してください。`,
        );
      }
  }
  await restorePendingSetInputs(db, new Set(rows.map((r) => r.id)));
  await db.transaction(
    "rw",
    [db.sessions, db.sets, db.wellness, db.queue],
    async () => {
      const session = await db.sessions.get(id);
      if (!session || session.deletedAt) throw Error("セッションがありません");
      if (session.status === "finished") return;
      const current = await db.sets
        .where("sessionId")
        .equals(id)
        .filter(
          (r) =>
            !r.deletedAt &&
            session.exercises.some((e) => e.exerciseId === r.exerciseId),
        )
        .toArray();
      if (!current.length) throw Error("保存するセットがありません");
      const stamp = new Date().toISOString();
      for (const row of current) {
        try {
          const valid = validatedSet(row);
          const warmup = row.setType === "warmup";
          const actualRir = row.completedAt ? row.rir : valid.rir;
          const defaultRir = actualRir === null;
          await save(
            db,
            "sets",
            revised({
              ...(row.completedAt ? row : valid),
              rir: warmup ? null : defaultRir ? { min: 1, max: 1 } : actualRir,
              rirRaw: warmup ? "" : valid.rirRaw,
              rirSource: warmup
                ? undefined
                : defaultRir
                  ? "default"
                  : (row.rirSource ?? "entered"),
              completedAt: row.completedAt ?? stamp,
            }),
          );
        } catch {
          throw Error(
            `セット${row.ordinal + 1}に入力途中または不正な値があります。入力を確認してください`,
          );
        }
      }
      await commitBodyWeightDraft(
        db,
        id,
        recordedDay ?? localDate(new Date(stamp)),
      );
      await save(
        db,
        "sessions",
        revised({
          ...session,
          status: "finished",
          endedAt: stamp,
          ...(recordedDay
            ? {
                performedDateLocal: recordedDay,
                timePrecision: "date" as const,
              }
            : {}),
        }),
      );
    },
  );
  clearBodyWeightDraft(db, id);
}
