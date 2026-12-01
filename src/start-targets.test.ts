import { it, expect, afterEach } from "vitest";
import { AppDB, seed, save, revised } from "./db";
import {
  prepareWorkout,
  ConditionRequired,
  refreshTargets,
  startFromSavedCondition,
} from "./start-targets";
import { emptyWellness, saveWellness, plannedMuscles } from "./wellness";
import { startWorkout, finishWorkout } from "./training";
import {
  generateRecommendations,
  decideRecommendation,
} from "./recommendations";
import { localDate } from "./model";
const opened: AppDB[] = [];
afterEach(async () => {
  for (const db of opened.splice(0)) await db.delete();
});
async function setup() {
  const db = new AppDB("targets-" + crypto.randomUUID());
  opened.push(db);
  await seed(db);
  const plans = await db.plans.toArray(),
    a = plans.find((p) => p.catalogKey === "A")!,
    b = plans.find((p) => p.catalogKey === "B")!;
  return { db, a, b };
}
async function ready(
  db: AppDB,
  plan: Awaited<ReturnType<typeof setup>>["a"],
  values: Record<string, number> = {},
) {
  const old = (await db.wellness.toArray()).find((w) => w.sessionId === null);
  await saveWellness(db, {
    ...(old ?? emptyWellness(null)),
    plannedPlanId: plan.id,
    fatigueByMuscle: {
      ...old?.fatigueByMuscle,
      ...Object.fromEntries(
        plannedMuscles(plan, await db.exercises.toArray()).map((m) => [m, 1]),
      ),
      ...values,
    },
  });
}
it("requires a saved condition for this exact menu and every planned muscle before creating a session", async () => {
  const { db, a, b } = await setup();
  await expect(prepareWorkout(db, a, "lb")).rejects.toBeInstanceOf(
    ConditionRequired,
  );
  expect(await db.sessions.count()).toBe(0);
  await ready(db, b);
  await expect(prepareWorkout(db, a, "lb")).rejects.toBeInstanceOf(
    ConditionRequired,
  );
  expect(await db.sessions.count()).toBe(0);
  await saveWellness(db, {
    ...(await db.wellness.toArray())[0],
    plannedPlanId: a.id,
    fatigueByMuscle: { 背中: 1 },
  });
  await expect(prepareWorkout(db, a, "lb")).rejects.toThrow();
  await ready(db, a);
  const id = await prepareWorkout(db, a, "lb");
  expect((await db.sessions.get(id))?.requiresTargetReview).toBe(false);
  expect(
    (await db.recommendations.toArray()).every((r) => r.status === "accepted"),
  ).toBe(true);
  expect(
    (await db.sets.toArray()).every(
      (r) => !r.completedAt && r.inputState?.reps === "",
    ),
  ).toBe(true);
});
it("switches menus by pausing drafts and restores all existing input without overwriting it", async () => {
  const { db, a, b } = await setup();
  await ready(db, a);
  const first = await prepareWorkout(db, a, "lb"),
    row = (await db.sets.where("sessionId").equals(first).toArray())[0];
  await save(
    db,
    "sets",
    revised({
      ...row,
      notes: "フォームの途中メモ",
      inputState: {
        weight: "82",
        reps: "",
        rir: "1~",
        weightTouched: true,
        repsTouched: false,
      },
    }),
  );
  const before = await db.sets.where("sessionId").equals(first).toArray();
  await ready(db, b);
  const second = await prepareWorkout(db, b, "lb");
  expect(second).not.toBe(first);
  expect((await db.sessions.get(first))?.status).toBe("paused");
  await ready(db, a);
  expect(await prepareWorkout(db, a, "lb")).toBe(first);
  expect((await db.sessions.get(second))?.status).toBe("paused");
  expect(await db.sets.where("sessionId").equals(first).toArray()).toEqual(
    before,
  );
});
it("uses latest actuals directly and ignores unrelated back fatigue on a chest day", async () => {
  const { db, b } = await setup(),
    old = await startWorkout(db, b, "lb");
  for (const row of await db.sets.where("sessionId").equals(old).toArray())
    await save(
      db,
      "sets",
      revised({
        ...row,
        reps: 8,
        rir: { min: 2, max: 2 },
        completedAt: new Date().toISOString(),
      }),
    );
  await finishWorkout(db, old);
  await ready(db, b, { 背中: 5 });
  const original = JSON.stringify(await db.plans.get(b.id)),
    id = await prepareWorkout(db, b, "lb"),
    exercise = (await db.exercises.toArray()).find(
      (e) => e.name === "新チェストプレスマシン",
    )!,
    row = (await db.sets.where("sessionId").equals(id).toArray()).find(
      (r) => r.exerciseId === exercise.id && r.setType === "normal",
    )!;
  expect(row.reps).toBe(9);
  expect(row.completedAt).toBeNull();
  expect(row.inputState?.reps).toBe("");
  expect(JSON.stringify(await db.plans.get(b.id))).toBe(original);
  await ready(db, b, { 胸: 5, 背中: 1 });
  const r = (await generateRecommendations(db, id)).find(
    (r) => r.exerciseId === exercise.id,
  )!;
  expect(r.proposedTargets![0].reps).toBe(8);
  expect(r.rationale).toContain("疲労");
});
it.each([9, 10])(
  "protects actual reps and applies the weight floor at %i days",
  async (days) => {
    const { db, b } = await setup();
    const old = await startWorkout(db, b, "kg");
    const row = (await db.sets.where("sessionId").equals(old).toArray()).find(
      (r) => !r.isLocked && r.setType === "normal",
    )!;
    await save(
      db,
      "sets",
      revised({
        ...row,
        completedAt: new Date().toISOString(),
        weightKg: row.weightKg + 5,
        reps: row.reps + 4,
      }),
    );
    const date = new Date();
    date.setDate(date.getDate() - days);
    await finishWorkout(db, old, localDate(date));
    await ready(db, b, {
      [(await db.exercises.get(row.exerciseId))!.muscle]: 5,
    });
    const id = await prepareWorkout(db, b, "kg");
    const next = (await db.sets.where("sessionId").equals(id).toArray()).find(
      (r) => r.exerciseId === row.exerciseId && r.ordinal === row.ordinal,
    )!;
    expect(next.weightKg).toBe(row.weightKg + (days < 10 ? 5 : 0));
    expect(next.reps).toBe(row.reps + 4);
    const rec = (await generateRecommendations(db, id)).find(
      (r) => r.exerciseId === row.exerciseId,
    )!;
    const target = rec.proposedTargets!.find((t) => t.setId === next.id)!;
    target.reps--;
    await db.recommendations.put(rec);
    await expect(decideRecommendation(db, rec.id, true)).rejects.toThrow(
      "前回実績",
    );
  },
);
it("trades one rep for a confirmed small weight increment on a sufficiently easy set", async () => {
  const { db, a } = await setup();
  const old = await startWorkout(db, a, "kg");
  const exerciseId = a.exercises[0].exerciseId;
  const rows = (await db.sets.where("sessionId").equals(old).toArray()).filter(
    (r) => r.exerciseId === exerciseId,
  );
  expect(rows.length).toBeGreaterThanOrEqual(3);
  for (const r of rows) {
    await save(
      db,
      "sets",
      revised({
        ...r,
        completedAt: new Date().toISOString(),
        weightKg: 100 + r.ordinal,
        reps: 12,
        rir: { min: 2, max: 2 },
      }),
    );
  }
  await finishWorkout(db, old);
  await ready(db, a);
  const id = await prepareWorkout(db, a, "kg");
  const first = (await db.sets.where("sessionId").equals(id).toArray()).find(
    (r) => r.exerciseId === exerciseId && r.ordinal === 0,
  )!;
  expect([first.weightKg, first.reps]).toEqual([101, 11]);
});
it("deduplicates simultaneous starts", async () => {
  const { db, a } = await setup();
  await ready(db, a);
  const ids = await Promise.all([
    prepareWorkout(db, a, "lb"),
    prepareWorkout(db, a, "lb"),
  ]);
  expect(ids[0]).toBe(ids[1]);
  expect(await db.sessions.count()).toBe(1);
  expect(await db.recommendations.count()).toBe(4);
});
it("automatically applies refreshed safe targets and never changes already recorded sets", async () => {
  const { db, a } = await setup();
  await ready(db, a);
  const id = await prepareWorkout(db, a, "lb"),
    row = (await db.sets.where("sessionId").equals(id).toArray())[0];
  await save(
    db,
    "sets",
    revised({
      ...row,
      completedAt: new Date().toISOString(),
      reps: 7,
      rir: { min: 0, max: 0 },
    }),
  );
  const before = await db.sets.get(row.id),
    count = await db.recommendations.count();
  expect(await refreshTargets(db, id)).toBeGreaterThan(0);
  expect(await db.sets.get(row.id)).toEqual(before);
  const latest = (await db.recommendations.toArray()).slice();
  expect(latest.filter((r) => r.status === "accepted").length).toBeGreaterThan(
    count,
  );
});
it("starts the saved menu directly, refreshes untouched targets and keeps edited drafts", async () => {
  const { db, b } = await setup();
  await ready(db, b);
  const saved = (await db.wellness.toArray())[0];
  const id = await startFromSavedCondition(db, saved);
  expect((await db.sessions.get(id))?.planId).toBe(b.id);
  const rows = await db.sets.where("sessionId").equals(id).sortBy("ordinal");
  const row = rows[0];
  await save(
    db,
    "sets",
    revised({
      ...row,
      inputState: {
        ...row.inputState!,
        weight: "82",
        weightTouched: true,
        rir: "1~",
      },
      rirRaw: "1~",
      notes: "途中の記録",
    }),
  );
  const before = await db.sets.get(row.id),
    count = await db.recommendations.count();
  expect(await startFromSavedCondition(db, saved)).toBe(id);
  expect(await db.sets.get(row.id)).toEqual(before);
  expect(await db.sessions.count()).toBe(1);
  expect(await db.recommendations.count()).toBeGreaterThan(count);
});
it("does not start a session without a selected menu or complete saved condition", async () => {
  const { db, a } = await setup();
  const saved = await saveWellness(db, emptyWellness(null));
  await expect(startFromSavedCondition(db, saved)).rejects.toThrow("メニュー");
  const partial = await saveWellness(db, {
    ...saved,
    plannedPlanId: a.id,
    fatigueByMuscle: { 背中: 1 },
  });
  await expect(startFromSavedCondition(db, partial)).rejects.toBeInstanceOf(
    ConditionRequired,
  );
  expect(await db.sessions.count()).toBe(0);
  expect((await db.wellness.get(partial.id))?.plannedPlanId).toBe(a.id);
});
it("keeps each untouched set matched to its original previous ordinal after earlier sets have been entered", async () => {
  const { db, a } = await setup(),
    old = await startWorkout(db, a, "lb");
  const oldRows = await db.sets.where("sessionId").equals(old).toArray();
  for (const r of oldRows)
    await save(
      db,
      "sets",
      revised({
        ...r,
        weightKg: 40 + r.ordinal * 10,
        reps: 8,
        rir: null,
        completedAt: new Date().toISOString(),
      }),
    );
  await finishWorkout(db, old);
  await ready(db, a);
  const saved = (await db.wellness.toArray())[0],
    id = await startFromSavedCondition(db, saved);
  const exerciseId = a.exercises[0].exerciseId;
  let rows = (await db.sets.where("sessionId").equals(id).toArray())
    .filter((r) => r.exerciseId === exerciseId && r.setType === "normal")
    .sort((a, b) => a.ordinal - b.ordinal);
  expect(rows[1].weightKg).toBe(50);
  const r = rows[0];
  await save(
    db,
    "sets",
    revised({
      ...r,
      inputState: {
        ...r.inputState!,
        weight: "82",
        weightTouched: true,
        rir: "1~",
      },
      rirRaw: "1~",
    }),
  );
  await startFromSavedCondition(db, saved);
  rows = (await db.sets.where("sessionId").equals(id).toArray())
    .filter((r) => r.exerciseId === exerciseId && r.setType === "normal")
    .sort((a, b) => a.ordinal - b.ordinal);
  expect(rows[0].inputState?.weight).toBe("82");
  expect(rows[1].weightKg).toBe(50);
});

it("adds one rep below the side raise ceiling and advances 15 lb to the available 20 lb", async () => {
  const { db, b } = await setup();
  const old = await startWorkout(db, b, "lb");
  const exerciseId = b.exercises[3].exerciseId;
  const working = await db.sets
    .where("sessionId")
    .equals(old)
    .filter((row) => row.exerciseId === exerciseId && row.setType === "normal")
    .sortBy("ordinal");
  for (const [i, row] of working.entries()) {
    await save(
      db,
      "sets",
      revised({
        ...row,
        reps: [17, 18, 8][i],
        defaultReps: [17, 18, 9][i],
        rir: { min: 2, max: 2 },
        rirSource: "entered",
        completedAt: new Date().toISOString(),
      }),
    );
  }
  await finishWorkout(db, old);
  await ready(db, b);
  const next = await prepareWorkout(db, b, "lb");
  const targets = await db.sets
    .where("sessionId")
    .equals(next)
    .filter((row) => row.exerciseId === exerciseId)
    .sortBy("ordinal");
  expect(
    targets.map((row) => [row.setType, Math.round(row.inputWeight!), row.reps]),
  ).toEqual([
    ["warmup", 8, 8],
    ["normal", 15, 18],
    ["normal", 20, 17],
    ["normal", 15, 8],
  ]);
});
