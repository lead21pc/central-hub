import { useMemo, useState } from "react";
import { App } from "./App";
import { createDefaultRegistry } from "./core/defaultRegistry";
import type { Services } from "./core/registry";
import { JsonLocalCaseStore } from "./core/store/caseStore";
import { sampleCases } from "./niches/fixtures";
import { legacyAskViaTauri } from "./transforms/legacyAskService";
import { Workbench } from "./ui/workbench/Workbench";
import "./ui/workbench/workbench.css";

const inTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

type Tab = "workbench" | "chat";

/**
 * Two tabs: the new workbench, and the old chat as a side tab. The chat mounts on first open and
 * stays mounted, so a running turn is not lost when switching back.
 */
export function Root() {
  const [tab, setTab] = useState<Tab>(() => (new URLSearchParams(window.location.search).get("tab") === "chat" ? "chat" : "workbench"));
  const [chatMounted, setChatMounted] = useState(tab === "chat");
  const registry = useMemo(() => createDefaultRegistry(), []);
  const store = useMemo(() => new JsonLocalCaseStore(window.localStorage), []);
  const services = useMemo<Services>(() => (inTauri() ? { legacyAsk: legacyAskViaTauri } : {}), []);
  const cases = useMemo(() => sampleCases(), []);
  const open = (t: Tab) => { setTab(t); if (t === "chat") setChatMounted(true); };
  return (
    <div className="ais-root">
      <div className="ais-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === "workbench"} className={tab === "workbench" ? "is-active" : undefined} onClick={() => open("workbench")}>Bàn làm việc</button>
        <button type="button" role="tab" aria-selected={tab === "chat"} className={tab === "chat" ? "is-active" : undefined} onClick={() => open("chat")}>Hỏi đáp (pipeline cũ)</button>
      </div>
      <div className="ais-tab-body" hidden={tab !== "workbench"}>
        <Workbench registry={registry} services={services} initialCases={cases} store={store} />
      </div>
      {chatMounted ? <div className="ais-tab-body ais-chat-tab" hidden={tab !== "chat"}><App /></div> : null}
    </div>
  );
}
