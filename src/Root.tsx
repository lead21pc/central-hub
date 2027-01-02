import { useEffect, useMemo, useRef, useState } from "react";
import { App } from "./App";
import { createDefaultRegistry } from "./core/defaultRegistry";
import type { Services } from "./core/registry";
import { JsonLocalCaseStore, type CaseStore } from "./core/store/caseStore";
import { LocalPageStore, type PageStore } from "./core/read/pageStore";
import { migrateLocalToSqlite, SqliteCaseStore, SqlitePageStore } from "./core/store/sqliteStore";
import { aisStore, safeFetchWebPage } from "./bridge/tauriBridge";
import { createPageReader } from "./sources/pageReader";
import { braveSearchViaTauri, createLoopModelViaTauri, defaultLoopChoice, loadLoopChoice, saveLoopChoice, type LoopModelChoice } from "./transforms/loopServices";
import { LOOP_MODEL_DEFAULT } from "./transforms/aisLoop";
import type { ProfileChoice } from "./transforms/legacyAskService";
import { LoopModelPicker } from "./ui/workbench/LoopModelPicker";
import { sampleCases } from "./niches/fixtures";
import { legacyAskViaTauri, listProfilesViaTauri, runLegacyTurnViaTauri } from "./transforms/legacyAskService";
import { DEFAULT_CAP_USD } from "./core/steps/engine";
import type { RunTurn } from "./measure/baseline";
import { MeasurePanel } from "./ui/measure/MeasurePanel";
import { APP_VERSION } from "./version";
import type { UiLanguage } from "./hub/types";
import { LANGUAGE_STORAGE_KEY, translate, WorkbenchLanguage } from "./ui/workbench/text";
import { Workbench } from "./ui/workbench/Workbench";
import "./ui/workbench/workbench.css";

const inTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

type Tab = "workbench" | "measure" | "chat";

function initialLanguage(): UiLanguage {
  try {
    const saved = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (saved === "en" || saved === "vi") return saved;
  } catch { /* storage unavailable */ }
  return "vi";
}

/** VI | EN switch. Changing it re-renders every screen at once; nothing is reloaded. */
export function LanguageSwitch({ value, onChange }: { value: UiLanguage; onChange: (l: UiLanguage) => void }) {
  return (
    <div className="ais-lang" role="group" aria-label={value === "vi" ? "Ngôn ngữ" : "Language"}>
      {(["vi", "en"] as const).map((l) => (
        <button key={l} type="button" aria-pressed={value === l} className={value === l ? "is-active" : undefined} onClick={() => onChange(l)}>
          {l.toUpperCase()}
        </button>
      ))}
    </div>
  );
}

/**
 * Two tabs: the new workbench, and the old chat as a side tab. The chat mounts on first open and
 * stays mounted, so a running turn is not lost when switching back.
 */
export function Root() {
  const [tab, setTab] = useState<Tab>(() => {
    const q = new URLSearchParams(window.location.search).get("tab");
    return q === "chat" || q === "measure" ? q : "workbench";
  });
  const [chatMounted, setChatMounted] = useState(tab === "chat");
  // The desktop app keeps cases and pages in SQLite; a plain browser (development) uses local storage.
  const { pages, store } = useMemo<{ pages: PageStore; store: CaseStore }>(() => {
    const localPages = new LocalPageStore(window.localStorage);
    const localCases = new JsonLocalCaseStore(window.localStorage);
    if (!inTauri()) return { pages: localPages, store: localCases };
    const sqlPages = new SqlitePageStore(aisStore);
    const sqlCases = new SqliteCaseStore(aisStore);
    const migrated = migrateLocalToSqlite(window.localStorage, localCases, localPages, localPages.hashes(), sqlCases, sqlPages)
      .catch((error) => { console.warn("Local cases were not copied to SQLite; they stay in local storage:", error); return null; });
    const store: CaseStore = {
      kind: "sqlite",
      list: async () => { await migrated; return sqlCases.list(); },
      save: (c) => sqlCases.save(c),
      remove: (id) => sqlCases.remove(id),
    };
    return { pages: sqlPages, store };
  }, []);
  const readPage = useMemo(() => (inTauri()
    ? createPageReader((url, t, signal, opts) => safeFetchWebPage(url, t, signal, undefined, opts), pages)
    : undefined), [pages]);
  const search = useMemo(() => (inTauri() ? braveSearchViaTauri : undefined), []);
  const registry = useMemo(() => createDefaultRegistry({ readPage, search }), [readPage, search]);
  const [profiles, setProfiles] = useState<ProfileChoice[]>([]);
  const [loopChoice, setLoopChoice] = useState<LoopModelChoice | null>(() => loadLoopChoice(window.localStorage));
  const choiceRef = useRef(loopChoice);
  choiceRef.current = loopChoice;
  useEffect(() => {
    if (!inTauri()) return;
    void listProfilesViaTauri().then((list) => {
      setProfiles(list);
      setLoopChoice((cur) => (cur && list.some((p) => p.id === cur.profileId && p.kind === "openai-compatible") ? cur : defaultLoopChoice(list)));
    }).catch(() => undefined);
  }, []);
  const changeLoopChoice = (c: LoopModelChoice) => { setLoopChoice(c); saveLoopChoice(window.localStorage, c); };
  const loopModel = useMemo(() => (inTauri() ? createLoopModelViaTauri(() => choiceRef.current) : undefined), []);
  const services = useMemo<Services>(() => ({
    pages, modelName: loopChoice?.model ?? LOOP_MODEL_DEFAULT,
    ...(inTauri() ? { legacyAsk: legacyAskViaTauri, readPage, ...(search ? { search } : {}), ...(loopModel ? { model: loopModel } : {}) } : {}),
  }), [pages, readPage, search, loopModel, loopChoice]);
  const cases = useMemo(() => sampleCases(), []);
  const runTurn = useMemo<RunTurn | undefined>(() => (inTauri()
    ? async (q, signal, profileId) => runLegacyTurnViaTauri(q, { sessionId: "baseline", signal, capUsd: DEFAULT_CAP_USD, profileId, requirePrice: true })
    : undefined), []);
  const listProfiles = useMemo(() => (inTauri() ? listProfilesViaTauri : undefined), []);
  const [lang, setLang] = useState<UiLanguage>(initialLanguage);
  const changeLang = (l: UiLanguage) => {
    setLang(l);
    document.documentElement.lang = l;
    try { window.localStorage.setItem(LANGUAGE_STORAGE_KEY, l); } catch { /* storage unavailable */ }
  };
  const open = (t: Tab) => { setTab(t); if (t === "chat") setChatMounted(true); };
  return (
    <WorkbenchLanguage.Provider value={lang}>
      <div className="ais-root">
        <div className="ais-tabs">
          <div role="tablist" className="ais-tablist">
            <button type="button" role="tab" aria-selected={tab === "workbench"} className={tab === "workbench" ? "is-active" : undefined} onClick={() => open("workbench")}>{translate(lang, "Bàn làm việc")}</button>
            <button type="button" role="tab" aria-selected={tab === "measure"} className={tab === "measure" ? "is-active" : undefined} onClick={() => open("measure")}>{translate(lang, "Đo baseline")}</button>
            <button type="button" role="tab" aria-selected={tab === "chat"} className={tab === "chat" ? "is-active" : undefined} onClick={() => open("chat")}>{translate(lang, "Hỏi đáp (pipeline cũ)")}</button>
          </div>
          <LanguageSwitch value={lang} onChange={changeLang} />
        </div>
        <div className="ais-tab-body" hidden={tab !== "workbench"}>
          <Workbench registry={registry} services={services} initialCases={cases} store={store}
            toolbar={inTauri() ? <LoopModelPicker profiles={profiles} value={loopChoice} onChange={changeLoopChoice} /> : undefined} />
        </div>
        <div className="ais-tab-body ais-measure-tab" hidden={tab !== "measure"}>
          <MeasurePanel runTurn={runTurn} listProfiles={listProfiles} storage={window.localStorage} appVersion={APP_VERSION} />
        </div>
        {chatMounted ? <div className="ais-tab-body ais-chat-tab" hidden={tab !== "chat"}><App uiLanguage={lang} onUiLanguageChange={changeLang} /></div> : null}
      </div>
    </WorkbenchLanguage.Provider>
  );
}
