import { SLOTS } from "../../core/slots";
import type { Registry } from "../../core/registry";
import type { CaseStore } from "../../core/store/caseStore";
import { NotPluggedBadge } from "../evidence/chips";

export function SlotPanel({ registry, store }: { registry: Registry; store?: CaseStore }) {
  const states = SLOTS.map((s) => ({ s, state: s.probe(registry, store) }));
  const plugged = states.filter((x) => x.state === "plugged").length;
  return (
    <details className="ais-slots">
      <summary>Chỗ cắm: {plugged}/{SLOTS.length} đã cắm</summary>
      <ul>
        {states.map(({ s, state }) => (
          <li key={s.id}>
            <span>{s.label}</span>
            {state === "plugged" ? <span className="ais-chip ais-chip-ok">Đã cắm</span>
              : state === "sample" ? <span className="ais-chip ais-chip-info">Tạm: ước tính, thật ở {s.milestone}</span>
              : <NotPluggedBadge milestone={s.milestone} />}
          </li>
        ))}
      </ul>
    </details>
  );
}
