import { MODEL_PRICES } from "../../core/pricing";
import type { LoopModelChoice } from "../../transforms/loopServices";
import type { ProfileChoice } from "../../transforms/legacyAskService";
import { useT } from "./text";

/**
 * The API profile (key and endpoint) and model the AIS loop runs on. Only API profiles are offered,
 * and only models with a price on file, so every step can be held to the cap.
 */
export function LoopModelPicker({ profiles, value, onChange }: { profiles: ProfileChoice[]; value: LoopModelChoice | null; onChange: (c: LoopModelChoice) => void }) {
  const t = useT();
  const api = profiles.filter((p) => p.kind === "openai-compatible");
  if (!api.length) return <span className="ais-quiet">{t("Vòng AIS cần một hồ sơ API: thêm ở Settings của tab Hỏi đáp.")}</span>;
  const profileId = value?.profileId ?? api[0]!.id;
  const model = value?.model ?? "gpt-6.1-terra";
  return (
    <span className="ais-row-gap ais-loop-model">
      <span className="ais-quiet">{t("Model vòng AIS")}</span>
      <select aria-label={t("Hồ sơ API")} value={profileId} onChange={(e) => onChange({ profileId: e.target.value, model })}>
        {api.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <select aria-label={t("Model")} value={model} onChange={(e) => onChange({ profileId, model: e.target.value })}>
        {Object.entries(MODEL_PRICES).map(([id, p]) => <option key={id} value={id}>{id} · ${p.input}/${p.output} {t("mỗi 1M token")}</option>)}
      </select>
    </span>
  );
}
