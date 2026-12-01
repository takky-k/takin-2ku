import { type Entities, displayToKg, kgToDisplay } from "./model";
type Exercise = Entities["exercises"];
export const muscleGroup = (muscle: string) => muscle.replace(/[（(].*$/, "").trim();
export function workoutPolicy(e?: Exercise) {
  const name = e?.name ?? "";
  const triceps = /トリ[セサ]ップ|triceps/i.test(name);
  const lateral = /サイドレイズ|lateral raise/i.test(name);
  const incline = /インクライン|incline/i.test(name);
  const biceps = /バイセップ|biceps/i.test(name);
  const isolation = e?.category === "isolation";
  const min = lateral ? 12 : isolation && !biceps ? 10 : incline || biceps ? 8 : 6;
  const max = lateral ? 20 : isolation && !biceps ? 15 : incline || biceps ? 12 : 10;
  return { min, max, stepLb: triceps ? 10 : 5, rest: triceps || !isolation ? 120 : 90 };
}
export function warmupWeight(kg: number, e?: Exercise) {
  const step = workoutPolicy(e).stepLb;
  return displayToKg(Math.floor(kgToDisplay(kg, "lb") * 0.5 / step) * step, "lb");
}
export function affectedMuscles(e: Pick<Exercise,"muscle"|"name">) {
  const main = muscleGroup(e.muscle);
  return /チェストプレス|chest press/i.test(e.name) ? [main,"肩","上腕三頭筋"] : /ラットプル|ロウ|row|pulldown/i.test(e.name) ? [main,"肩","上腕二頭筋"] : [main];
}
