import { it, expect, afterEach, vi } from "vitest";
import {
  AppDB,
  seed,
  meta,
  save,
  revised,
  exportBackup,
  parseBackup,
} from "./db";
import { startWorkout, comparison, finishWorkout } from "./training";
import { localDate } from "./model";
import { importHealth } from "./health";
import {
  generateRecommendations,
  decideRecommendation,
  largeReduction,
} from "./recommendations";
const opened: AppDB[] = [];
async function setup() {
  const d = new AppDB("training-" + crypto.randomUUID());
  opened.push(d);
  await seed(d);
  const p = (await d.plans.toArray()).find((p) => p.catalogKey === "A")!;
  return { d, p };
}
afterEach(async () => {
  vi.useRealTimers();
  for (const d of opened.splice(0)) await d.delete();
});
it("uses imported sleep as evidence and rechecks short sleep at approval without inventing a performance penalty", async () => {
  const { d, p } = await setup(),
    previous = await startWorkout(d, p, "lb");
  for (const row of await d.sets.where("sessionId").equals(previous).toArray())
    await save(
      d,
      "sets",
      revised({
        ...row,
        completedAt: new Date().toISOString(),
        rir: { min: 2, max: 2 },
      }),
    );
  await finishWorkout(d, previous);
  const current = await startWorkout(d, p, "lb"),
    before = await generateRecommendations(d, current);
  const increased = before.find((r) =>
    r.proposedTargets?.some(
      (t) => t.reps > p.exercises[0].plannedSets![0].reps,
    ),
  );
  expect(increased).toBeDefined();
  const date = localDate();
  await importHealth(d, {
    app: "takin-2ku-health",
    schemaVersion: 1,
    samples: [
      {
        type: "sleep",
        source: "Synthetic QA",
        dateLocal: date,
        startAt: date + "T00:00:00Z",
        endAt: date + "T05:00:00Z",
        stage: "asleep",
      },
    ],
  });
  await expect(decideRecommendation(d, increased!.id, true)).rejects.toThrow(
    "疲労",
  );
  const after = await generateRecommendations(d, current);
  expect(after[0].rationale).toContain("6時間未満");
  expect(after[0].rationale).toContain("300分");
  expect(after[0].evidenceIds).toContain((await d.health.toArray())[0].id);
});
it("seeds exact A/B planned sets, no real history or legs, defaults to lb and four days", async () => {
  const { d, p } = await setup();
  expect(p.exercises.reduce((n, e) => n + e.targetSets, 0)).toBe(12);
  expect(
    (await d.exercises.toArray()).some((e) => e.name === "ダンベルシュラッグ"),
  ).toBe(false);
  const b = (await d.plans.toArray()).find((p) => p.catalogKey === "B")!;
  expect(b.exercises.reduce((n, e) => n + e.targetSets, 0)).toBe(12);
  expect(
    p.exercises[0].plannedSets?.map((s) => [s.inputWeight, s.reps]),
  ).toEqual([
    [100, 8],
    [100, 7],
    [90, 8],
  ]);
  expect((await d.exercises.toArray()).some((e) => e.muscle === "脚")).toBe(
    false,
  );
  expect(await d.sessions.count()).toBe(0);
  expect((await d.profiles.get("main"))?.targetDaysPerWeek).toBe(4);
});
it("bases next targets on latest same-machine actuals rather than stale template weights", async () => {
  const { d, p } = await setup(),
    previous = await startWorkout(d, p, "lb"),
    exercise = p.exercises[0].exerciseId;
  for (const row of await d.sets.where("sessionId").equals(previous).toArray())
    await save(
      d,
      "sets",
      revised({
        ...row,
        weightKg: row.weightKg * 1.1,
        reps: 10,
        completedAt: new Date().toISOString(),
        rir: { min: 1, max: 2 },
      }),
    );
  await finishWorkout(d, previous);
  const current = await startWorkout(d, p, "lb"),
    rec = (await generateRecommendations(d, current)).find(
      (r) => r.exerciseId === exercise,
    )!;
  expect(rec.proposedTargets![0].weightKg).toBeCloseTo(
    p.exercises[0].plannedWeightKg * 1.1,
  );
  expect(rec.proposedTargets![0].reps).toBe(10);
  await decideRecommendation(d, rec.id, true);
  const row = await d.sets.get(rec.proposedTargets![0].setId);
  expect(row?.weightKg).toBe(rec.proposedTargets![0].weightKg);
  expect(row?.completedAt).toBeNull();
  expect(row?.inputState?.reps).toBe("");
  expect((await d.plans.get(p.id))?.exercises[0].plannedWeightKg).toBe(
    p.exercises[0].plannedWeightKg,
  );
});
it("starts atomically with null actual RIR and separate target RIR and rest", async () => {
  const { d, p } = await setup();
  const ids = await Promise.all([
    startWorkout(d, p, "lb"),
    startWorkout(d, p, "lb"),
  ]);
  expect(ids[0]).toBe(ids[1]);
  expect(await d.sessions.count()).toBe(1);
  const sets = await d.sets.toArray();
  expect(sets.filter((s) => s.setType === "normal")).toHaveLength(12);
  expect(sets.filter((s) => s.setType === "warmup")).toHaveLength(3);
  expect(
    sets.every(
      (s) =>
        s.rir === null &&
        (s.setType === "warmup"
          ? s.targetRir === null
          : s.targetRir?.min === 2),
    ),
  ).toBe(true);
  expect(
    sets.find((s) => s.exerciseId === p.exercises[0].exerciseId)?.restSeconds,
  ).toBe(120);
});
it("approves only session targets, never template or completed sets, and rejects stale approvals", async () => {
  const { d, p } = await setup();
  const id = await startWorkout(d, p, "lb");
  const original = JSON.stringify(await d.plans.get(p.id));
  const r = (await generateRecommendations(d, id))[0];
  const before = await d.sets.get(r.proposedTargets![0].setId);
  expect(before?.revision).toBe(r.setRevisions![before!.id]);
  await decideRecommendation(d, r.id, true);
  expect((await d.recommendations.get(r.id))?.status).toBe("accepted");
  expect(JSON.stringify(await d.plans.get(p.id))).toBe(original);
  await expect(decideRecommendation(d, r.id, true)).rejects.toThrow();
  const r2 = (await generateRecommendations(d, id))[0];
  const set = (await d.sets.get(r2.proposedTargets![0].setId))!;
  await save(
    d,
    "sets",
    revised({ ...set, completedAt: new Date().toISOString(), rir: null }),
  );
  await expect(decideRecommendation(d, r2.id, true)).rejects.toThrow("変更");
  expect((await d.sets.get(set.id))?.rir).toBeNull();
});
it("keeps same-machine comparison separate and finds previous-week same weekday", async () => {
  const { d, p } = await setup();
  await seed(d, true);
  const id = await startWorkout(d, p, "lb"),
    session = (await d.sessions.get(id))!;
  const e = session.exercises[0],
    row = (await d.sets.where("sessionId").equals(id).toArray()).find(
      (r) => r.exerciseId === e.exerciseId && r.setType === "normal",
    )!;
  const at = new Date("2026-09-17T12:00:00"),
    prior = {
      ...session,
      ...meta(),
      status: "finished" as const,
      startedAt: "2026-09-10T12:00:00.000Z",
      performedDateLocal: "2026-09-10",
    };
  const set = {
    ...row,
    ...meta(),
    sessionId: prior.id,
    completedAt: prior.startedAt,
  };
  expect(
    comparison([prior], [set], e.exerciseId, e.equipmentId, at).sameSlot?.id,
  ).toBe(prior.id);
  expect(
    comparison(
      [prior],
      [{ ...set, equipmentId: "別の機器" }],
      e.exerciseId,
      e.equipmentId,
      at,
    ).previous,
  ).toBeUndefined();
});
it("migrates v2 JSON without losing existing records", async () => {
  const { d } = await setup();
  const b = JSON.parse(JSON.stringify(await exportBackup(d)));
  b.schemaVersion = 2;
  delete b.data.importRows;
  delete b.data.importBatches;
  for (const rows of Object.values(b.data) as { schemaVersion: number }[][])
    for (const r of rows) r.schemaVersion = 2;
  const migrated = parseBackup(JSON.stringify(b));
  expect(migrated.schemaVersion).toBe(3);
  expect(migrated.data.plans).toHaveLength(2);
  expect(migrated.data.importRows).toEqual([]);
});
it("flags large reductions without calling them medical thresholds", () => {
  expect(largeReduction(100, 89, 10, 7).review).toBe(true);
  expect(largeReduction(100, 90, 10, 8).review).toBe(false);
});
it("does not finalize an incomplete range input, and finishing twice keeps the original end time", async () => {
  const { d, p } = await setup();
  const id = await startWorkout(d, p, "lb"),
    row = (await d.sets
      .where("sessionId")
      .equals(id)
      .filter((r) => r.setType === "normal")
      .first())!;
  await save(
    d,
    "sets",
    revised({
      ...row,
      completedAt: new Date().toISOString(),
      rir: { min: 1, max: 1 },
    }),
  );
  const key = `takin-table-draft-${d.name}-${row.id}-lb`;
  localStorage.setItem(
    key,
    JSON.stringify({ weight: "100", reps: "8", rir: "1~" }),
  );
  await expect(finishWorkout(d, id)).rejects.toThrow("入力途中");
  expect((await d.sessions.get(id))?.status).toBe("active");
  localStorage.removeItem(key);
  await finishWorkout(d, id);
  const ended = (await d.sessions.get(id))!.endedAt;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(Date.parse(ended!) + 60000));
  await finishWorkout(d, id);
  expect((await d.sessions.get(id))?.endedAt).toBe(ended);
});
it("rechecks new pain before approval, preserves null wellness, and keeps manually locked targets fixed", async () => {
  const { d, p } = await setup();
  const previous = await startWorkout(d, p, "lb");
  for (const row of await d.sets.where("sessionId").equals(previous).toArray())
    await save(
      d,
      "sets",
      revised({
        ...row,
        rir: { min: 2, max: 2 },
        completedAt: new Date().toISOString(),
      }),
    );
  await finishWorkout(d, previous);
  p.exercises[1].plannedSets!.forEach((s) => {
    s.isLocked = true;
  });
  const id = await startWorkout(d, p, "lb"),
    recommendations = await generateRecommendations(d, id);
  const r = recommendations.find(
    (r) => r.exerciseId === p.exercises[0].exerciseId,
  )!;
  const original = (await d.sets.get(r.proposedTargets![0].setId))!;
  expect(r.proposedTargets![0].reps).toBe(original.reps + 1);
  const locked = recommendations.find(
    (r) => r.exerciseId === p.exercises[1].exerciseId,
  )!;
  expect(locked.proposedTargets![0].reps).toBe(
    p.exercises[1].plannedSets![0].reps,
  );
  await save(d, "wellness", {
    ...meta(),
    sessionId: null,
    dateLocal: localDate(),
    sleepHours: null,
    mood: null,
    fatigue: null,
    sorenessByMuscle: {},
    painFlag: true,
    bodyWeightKg: null,
    notes: "",
  });
  await expect(decideRecommendation(d, r.id, true)).rejects.toThrow("痛み");
  expect((await d.sets.get(original.id))?.reps).toBe(original.reps);
  const updated = await generateRecommendations(d, id);
  expect(
    updated.find((x) => x.exerciseId === r.exerciseId)!.proposedTargets![0]
      .reps,
  ).toBe(original.reps);
  expect((await d.wellness.toArray())[0].fatigue).toBeNull();
});
it("warms up the first exercise per main muscle and carries the recorded load into the next session", async () => {
  const { d } = await setup();
  const plan = (await d.plans.toArray()).find((p) => p.catalogKey === "B")!;
  const first = await startWorkout(d, plan, "lb");
  const rows = await d.sets.where("sessionId").equals(first).toArray();
  const warmups = rows.filter((row) => row.setType === "warmup");
  expect(warmups.map((row) => row.exerciseId).sort()).toEqual(
    [0, 3, 4].map((index) => plan.exercises[index].exerciseId).sort(),
  );
  const chest = warmups.find(
    (row) => row.exerciseId === plan.exercises[0].exerciseId,
  )!;
  const shoulder = warmups.find(
    (row) => row.exerciseId === plan.exercises[3].exerciseId,
  )!;
  expect([chest.inputWeight, shoulder.inputWeight]).toEqual([60, 8]);
  const { displayToKg } = await import("./model");
  await save(
    d,
    "sets",
    revised({ ...chest, weightKg: displayToKg(50, "lb"), inputWeight: 50 }),
  );
  await finishWorkout(d, first);
  expect(await d.sets.get(chest.id)).toMatchObject({
    rir: null,
    targetRir: null,
  });
  const next = await startWorkout(d, plan, "lb");
  const repeated = await d.sets
    .where("sessionId")
    .equals(next)
    .filter(
      (row) => row.setType === "warmup" && row.exerciseId === chest.exerciseId,
    )
    .first();
  expect(repeated).toMatchObject({
    inputWeight: 50,
    ordinal: -1,
    targetRir: null,
  });
});
