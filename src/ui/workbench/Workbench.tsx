import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Registry, Services } from "../../core/registry";
import { SLOTS } from "../../core/slots";
import { approveStep, DEFAULT_CAP_USD, proposeStep, runStep, skipStep, startNewTurn } from "../../core/steps/engine";
import type { CaseStore } from "../../core/store/caseStore";
import type { Case, Depth, EntityRef, NicheId, Quote, Source } from "../../core/types";
import { DEPTH_STEP_BUDGET } from "../../core/types";
import { NotPluggedBadge } from "../evidence/chips";
import { ResultGrid } from "../evidence/ResultGrid";
import { DetailsPane } from "./DetailsPane";
import { SlotPanel } from "./SlotPanel";
import { SourceBoard } from "./SourceBoard";
import { CostMeter, StepQueue } from "./StepQueue";
import { useT } from "./text";
import { nextLoopStep } from "../../transforms/aisLoop";
import { PageSearch } from "./PageSearch";
import { SpecDraftCard } from "./SpecDraftCard";
import { approveSpecDraft, dismissSpecDraft } from "../../transforms/atClarify";

const DEPTHS: Depth[] = ["NORMAL", "THOROUGH", "EXTENSIVE"];
const MODE_LABEL = { VERIFY: "VERIFY · kiểm khẳng định", RESEARCH: "RESEARCH · nghiên cứu", EXPLORE: "EXPLORE · khám phá", IDENTIFY: "IDENTIFY · nhận dạng" } as const;
const slotMilestone = (id: string) => SLOTS.find((s) => s.id === id)?.milestone ?? "later";

export interface WorkbenchProps {
  registry: Registry;
  services: Services;
  initialCases: Case[];
  store?: CaseStore;
  capUsd?: number;
  now?: () => string;
  /** Controls the host adds to the header, such as the loop model picker. */
  toolbar?: ReactNode;
}

export function emptyCase(niche: NicheId, now: string, registry: Registry): Case {
  const mod = registry.niche(niche);
  return {
    id: `case_${Date.parse(now).toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    title: `Hồ sơ ${mod?.label ?? niche} mới`, niche, createdAt: now, updatedAt: now, sample: false, turn: 1,
    taskSpec: { mode: mod?.modes[0] ?? "RESEARCH", niche, depth: "NORMAL", objective: "", conditions: [], priorityOrder: [], origin: "user", approved: false },
    clues: [], candidates: [], sources: [], reads: [], quotes: [], claims: [], offers: [], matches: [], questions: [], steps: [], notes: [],
  };
}

/** A pasted URL becomes a source in any niche. Nothing is read until a read step runs. */
export function addSource(c: Case, url: string, now: string): Case {
  let u: URL;
  try { u = new URL(url.trim()); } catch { return c; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return c;
  if (c.sources.some((s) => s.url === u.href)) return c;
  const host = u.hostname.replace(/^www\./, "");
  const source: Source = { id: `src_${c.sources.length + 1}_${Date.parse(now).toString(36)}`, url: u.href, title: u.href, publisher: host, originGroup: host, authority: "unknown" };
  return { ...c, sources: [...c.sources, source], updatedAt: now };
}

/**
 * A quote the user copied from a page the app has read. It starts unchecked; only the verify step,
 * in code, can mark it as found. It attaches to the latest read of that source that has page text.
 */
export function addQuote(c: Case, sourceId: string, text: string, now: string): Case {
  const t = text.trim();
  const read = [...c.reads].reverse().find((r) => r.sourceId === sourceId && r.how === "app" && r.pageHash && (r.level === "full" || r.level === "partial"));
  if (!t || !read) return c;
  const quote: Quote = { id: `q_${c.quotes.length + 1}_${Date.parse(now).toString(36)}`, readRecordId: read.id, text: t, verified: "unchecked" };
  return { ...c, quotes: [...c.quotes, quote], updatedAt: now };
}

/** Add what the user typed to the case, in the shape the niche uses. Text is stored as typed. */
export function addEntry(c: Case, text: string, now: string): Case {
  const t = text.trim();
  if (!t) return c;
  if (/^https?:\/\/\S+$/i.test(t)) return addSource(c, t, now);
  const n = Date.parse(now).toString(36);
  if (c.niche === "movie" || c.niche === "music") {
    return { ...c, clues: [...c.clues, { id: `C${c.clues.length + 1}_${n}`, text: t, role: "content", certainty: "fuzzy", modality: "text" }], updatedAt: now };
  }
  if (c.niche === "shopping" || c.niche === "food") {
    // The first line is what you are looking for; each later line is a condition, SOFT until AT or you make it HARD.
    if (!c.taskSpec.objective) return { ...c, title: t.slice(0, 80), taskSpec: { ...c.taskSpec, objective: t }, updatedAt: now };
    return { ...c, taskSpec: { ...c.taskSpec, conditions: [...c.taskSpec.conditions, { id: `k_${n}`, text: t, strength: "SOFT" }] }, updatedAt: now };
  }
  const claim = { id: `cl_${n}`, text: t, verdict: "UNCHECKED" as const, quoteIds: [] };
  if (!c.taskSpec.objective) {
    // In VERIFY the first line is the statement to check, so it is also the first claim that gets a verdict.
    const claims = c.niche === "verify" ? [...c.claims, claim] : c.claims;
    return { ...c, title: t.slice(0, 80), taskSpec: { ...c.taskSpec, objective: t }, claims, updatedAt: now };
  }
  return { ...c, claims: [...c.claims, claim], updatedAt: now };
}

/** Record the user's answer to a narrowing question. The answer becomes a new clue; no clue is edited. */
export function answerQuestion(c: Case, questionId: string, key: string, now: string): Case {
  const q = c.questions.find((x) => x.id === questionId);
  if (!q || q.answer) return c;
  const opt = q.options.find((o) => o.key === key);
  const clues = opt?.clueText
    ? [...c.clues, { id: `A_${questionId}`, text: opt.clueText, role: "content" as const, certainty: "firm" as const, modality: "text" as const, fromQuestionId: questionId }]
    : c.clues;
  return { ...c, clues, questions: c.questions.map((x) => (x.id === questionId ? { ...x, answer: key } : x)), updatedAt: now };
}

export function rejectCandidate(c: Case, candidateId: string, now: string): Case {
  return {
    ...c,
    candidates: c.candidates.map((k) => (k.id === candidateId ? { ...k, status: "REJECTED_BY_USER", statusReason: `Bạn loại lúc ${now}` } : k)),
    updatedAt: now,
  };
}

function TaskSpecStrip({ c }: { c: Case }) {
  const t = useT();
  const s = c.taskSpec;
  return (
    <section className="ais-card ais-spec" aria-label="TaskSpec">
      <div className="ais-row-gap">
        <span className="ais-chip ais-chip-info">{t(MODE_LABEL[s.mode])}</span>
        <span className="ais-chip ais-chip-muted">{t("Gói")}: {c.niche}</span>
        <span className="ais-quiet">{t(s.origin === "fixture" ? "TaskSpec mẫu" : s.origin === "at" ? "TaskSpec do AT lập" : "TaskSpec bạn nhập")}{t(s.approved ? ", đã duyệt" : ", chưa duyệt")}</span>
      </div>
      <p className="ais-objective">{s.objective || <span className="ais-quiet">{t("Chưa có mục tiêu. Gõ vào ô bên dưới.")}</span>}</p>
      {s.conditions.length ? (
        <div className="ais-row-gap">
          {s.conditions.map((k) => <span key={k.id} className={`ais-chip ${k.strength === "HARD" ? "ais-chip-warn" : "ais-chip-muted"}`}>{k.strength} · {k.text}</span>)}
        </div>
      ) : null}
      {s.missing?.length ? (
        <div className="ais-row-gap">
          <span className="ais-quiet">{t("Còn thiếu")}:</span>
          {s.missing.map((f) => <span key={f.id} className="ais-chip ais-chip-muted" title={t(f.question)}>{t(f.label)}</span>)}
        </div>
      ) : null}
    </section>
  );
}

function ClueBoard({ c, onAnswer }: { c: Case; onAnswer: (q: string, key: string) => void }) {
  const t = useT();
  if (c.niche !== "movie" && c.niche !== "music") return null;
  return (
    <section className="ais-card" aria-label={t("Mảnh nhớ")}>
      <h3>{t("Mảnh nhớ")}</h3>
      <div className="ais-clues">
        {c.clues.map((k) => (
          <div key={k.id} className={`ais-clue is-${k.role}`}>
            <div className="ais-row-gap">
              <span className="ais-chip ais-chip-muted">{t(k.role === "content" ? "nội dung" : "bối cảnh gặp")}</span>
              <span className="ais-chip ais-chip-muted">{t(k.certainty === "firm" ? "chắc" : "mang máng")}</span>
              {k.modality !== "text" ? <span className="ais-chip ais-chip-muted">{k.modality}</span> : null}
            </div>
            <div>{k.text}</div>
          </div>
        ))}
      </div>
      {c.questions.length ? <h3>{t("Câu hỏi thu hẹp")}</h3> : null}
      {c.questions.map((q) => (
        <div key={q.id} className="ais-question">
          <div>{q.text}</div>
          <div className="ais-quiet">{q.why}</div>
          <div className="ais-row-gap">
            {q.options.map((o) => (
              <button key={o.key} type="button" disabled={!!q.answer} className={q.answer === o.key ? "ais-btn" : "ais-btn-ghost"} onClick={() => onAnswer(q.id, o.key)}>{o.label}</button>
            ))}
          </div>
          {q.answer ? <div className="ais-quiet">{t("Đã ghi thành mảnh nhớ mới. Đối chiếu tự động với ứng viên cắm ở")} <NotPluggedBadge milestone="M5" /></div> : null}
        </div>
      ))}
    </section>
  );
}

function Notes({ c }: { c: Case }) {
  const t = useT();
  if (!c.notes.length) return null;
  return (
    <section className="ais-card" aria-label={t("Ghi chú chưa kiểm")}>
      <h3>{t("Ghi chú chưa kiểm")}</h3>
      <p className="ais-footnote">{t("Câu trả lời của pipeline cũ nằm riêng ở đây. Nó không được tính là bằng chứng và không đổi phán quyết nào.")}</p>
      {c.notes.map((n) => (
        <article key={n.id} className="ais-note">
          <div className="ais-quiet">{t(n.label)} · {n.createdAt}</div>
          <div className="ais-note-text">{n.text}</div>
        </article>
      ))}
    </section>
  );
}

function Composer({ c, onAdd, onClarify }: { c: Case; onAdd: (text: string) => void; onClarify: () => void }) {
  const t = useT();
  const [text, setText] = useState("");
  const hint0 = c.niche === "movie" || c.niche === "music" ? "Thêm một mảnh nhớ, đúng lời bạn nhớ…"
    : (c.niche === "shopping" || c.niche === "food") && c.taskSpec.objective ? "Thêm một điều kiện (mặc định SOFT)…"
    : c.taskSpec.objective ? "Thêm một khẳng định hoặc câu hỏi con…" : "Bạn cần kiểm hay tìm gì?";
  const hint = t(hint0);
  const submit = () => { if (text.trim()) { onAdd(text); setText(""); } };
  return (
    <footer className="ais-composer">
      <input
        aria-label={t("Nhập")}
        value={text}
        placeholder={hint}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
      />
      <button type="button" className="ais-btn" onClick={submit}>{t("Thêm")}</button>
      <span className="ais-attach" title={t("Thả ảnh: chưa có")}><button type="button" disabled>{t("Ảnh")}</button><NotPluggedBadge milestone={slotMilestone("image")} /></span>
      <span className="ais-attach" title={t("Thu âm: chưa có")}><button type="button" disabled>{t("Âm thanh")}</button><NotPluggedBadge milestone={slotMilestone("audio")} /></span>
      <span className="ais-attach" title={t("Gõ nhịp: chưa có")}><button type="button" disabled>{t("Gõ nhịp")}</button><NotPluggedBadge milestone={slotMilestone("hum-beat")} /></span>
      <button type="button" className="ais-btn-ghost" disabled={c.sample || !c.taskSpec.objective.trim() || !!c.specDraft}
        title={t("AT lập TaskSpec từ yêu cầu của bạn để bạn duyệt")} onClick={onClarify}>{t("Làm rõ yêu cầu")}</button>
    </footer>
  );
}

export function Workbench({ registry, services, initialCases, store, capUsd = DEFAULT_CAP_USD, now = () => new Date().toISOString(), toolbar }: WorkbenchProps) {
  const t = useT();
  const [cases, setCases] = useState<Case[]>(initialCases);
  const [caseId, setCaseId] = useState<string>(initialCases[0]?.id ?? "");
  const [selected, setSelected] = useState<EntityRef | null>(null);
  const [newNiche, setNewNiche] = useState<NicheId>("verify");
  const casesRef = useRef(cases);
  casesRef.current = cases;

  useEffect(() => {
    if (!store) return;
    let alive = true;
    void store.list().then((saved) => {
      if (!alive || !saved.length) return;
      setCases((prev) => [...prev.filter((p) => !saved.some((s) => s.id === p.id)), ...saved]);
    });
    return () => { alive = false; };
  }, [store]);

  const c = cases.find((x) => x.id === caseId) ?? cases[0];
  const update = (id: string, f: (c: Case) => Case) => {
    const cur = casesRef.current.find((x) => x.id === id);
    if (!cur) return undefined;
    const next = f(cur);
    casesRef.current = casesRef.current.map((x) => (x.id === id ? next : x));
    setCases(casesRef.current);
    if (store && !next.sample) void store.save(next);
    return next;
  };

  const module = c ? registry.niche(c.niche) : undefined;
  const view = useMemo(() => (c && module ? module.view(c) : null), [c, module]);
  if (!c || !module || !view) return <div className="ais-empty">{t("Chưa có hồ sơ nào.")}</div>;

  const entity: EntityRef = selected ?? view.rows[0]?.ref ?? { kind: "case", id: c.id };
  const selectRow = (rowId: string) => {
    const row = view.rows.find((r) => r.id === rowId);
    if (row) setSelected(row.ref);
  };
  const env = { model: services.modelName };
  const queue = (transformId: string, inputs: EntityRef[] = [entity]) => update(c.id, (x) => proposeStep(registry, x, transformId, inputs, now(), env));
  const approve = async (stepId: string) => {
    const next = update(c.id, (x) => approveStep(x, stepId, capUsd));
    if (next?.steps.find((s) => s.id === stepId)?.status !== "approved") return;
    const done = await runStep(registry, next, stepId, services, undefined, capUsd);
    update(c.id, () => done);
  };
  const nextStep = nextLoopStep(c);

  const groups = registry.listNiches().map((m) => ({ m, items: cases.filter((x) => x.niche === m.id) })).filter((g) => g.items.length);

  return (
    <div className="ais-workbench">
      <header className="ais-head">
        <div className="ais-row-gap">
          <h1>Authority Integrity Search</h1>
          {c.sample ? <span className="ais-chip ais-chip-muted">{t("Hồ sơ mẫu · dữ liệu minh hoạ, không được lưu")}</span> : null}
        </div>
        <div className="ais-row-gap">
          <span className="ais-quiet">{t("Độ sâu")}</span>
          {DEPTHS.map((d) => (
            <button key={d} type="button" className={c.taskSpec.depth === d ? "ais-btn" : "ais-btn-ghost"}
              onClick={() => update(c.id, (x) => ({ ...x, taskSpec: { ...x.taskSpec, depth: d } }))}>
              {d} · {DEPTH_STEP_BUDGET[d]}
            </button>
          ))}
          <CostMeter c={c} capUsd={capUsd} onNewTurn={() => update(c.id, (x) => startNewTurn(x, now()))} />
          {toolbar}
        </div>
      </header>
      <div className="ais-body">
        <nav className="ais-cases" aria-label={t("Hồ sơ")}>
          <div className="ais-pane-title">{t("Hồ sơ")}</div>
          {groups.map(({ m, items }) => (
            <div key={m.id}>
              {items.map((x) => (
                <button key={x.id} type="button" className={`ais-case${x.id === c.id ? " is-selected" : ""}`} onClick={() => { setCaseId(x.id); setSelected(null); }}>
                  <span className="ais-case-tag">{m.label}</span>
                  <span>{x.title}</span>
                </button>
              ))}
            </div>
          ))}
          <div className="ais-new-case">
            <select aria-label={t("Ngách")} value={newNiche} onChange={(e) => setNewNiche(e.target.value as NicheId)}>
              {registry.listNiches().map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            </select>
            <button type="button" className="ais-btn-ghost" onClick={() => {
              const created = emptyCase(newNiche, now(), registry);
              casesRef.current = [...casesRef.current, created];
              setCases(casesRef.current);
              if (store) void store.save(created);
              setCaseId(created.id);
              setSelected(null);
            }}>{t("Hồ sơ mới")}</button>
          </div>
          <SlotPanel registry={registry} store={store} />
        </nav>
        <main className="ais-center">
          <TaskSpecStrip c={c} />
          <SpecDraftCard c={c} onApprove={() => update(c.id, (x) => approveSpecDraft(x, now()))} onDismiss={() => update(c.id, (x) => dismissSpecDraft(x, now()))} />
          <ResultGrid view={view} selectedId={entity.id} onSelect={selectRow} />
          {entity.kind === "candidate" && c.candidates.find((k) => k.id === entity.id)?.status === "open" ? (
            <div className="ais-row-gap">
              <button type="button" className="ais-btn-ghost" onClick={() => update(c.id, (x) => rejectCandidate(x, entity.id, now()))}>{t("Loại ứng viên này")}</button>
              <span className="ais-quiet">{t("Ứng viên bị loại vẫn giữ lại trong hồ sơ, kèm lý do.")}</span>
            </div>
          ) : null}
          <ClueBoard c={c} onAnswer={(q, k) => update(c.id, (x) => answerQuestion(x, q, k, now()))} />
          <SourceBoard c={c} selectedId={entity.kind === "source" ? entity.id : undefined} onSelect={(id) => setSelected({ kind: "source", id })} />
          <PageSearch pages={services.pages} onAdd={(url) => update(c.id, (x) => addSource(x, url, now()))} />
          <StepQueue c={c} onApprove={(id) => void approve(id)} onSkip={(id) => update(c.id, (x) => skipStep(x, id))}
            next={c.sample ? null : nextStep} onProposeNext={() => nextStep && queue(nextStep.transformId, nextStep.inputs)} />
          <Notes c={c} />
        </main>
        <DetailsPane c={c} entity={entity} registry={registry} onQueue={queue} onAddQuote={(sourceId, text) => update(c.id, (x) => addQuote(x, sourceId, text, now()))} />
      </div>
      <Composer c={c} onAdd={(text) => update(c.id, (x) => addEntry(x, text, now()))} onClarify={() => queue("clarify-request", [{ kind: "case", id: c.id }])} />
    </div>
  );
}
