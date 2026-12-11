// Native transports already cancel their individual request on AbortSignal. This
// controller composes the user signal without ever aborting its owner.
export function createAisBudgetScope(userSignal?: AbortSignal, seconds?: number | null) {
  const controller = new AbortController();
  let expired = false;
  const onUserStop = () => controller.abort(userSignal?.reason);
  userSignal?.addEventListener("abort", onUserStop, { once: true });
  if (userSignal?.aborted) onUserStop();
  const timer = seconds && Number.isFinite(seconds) && seconds > 0 ? setTimeout(() => {
    if (userSignal?.aborted) { onUserStop(); return; }
    expired = true;
    controller.abort("ais_time_budget");
  }, Math.min(seconds * 1000, 2_147_483_647)) : undefined;
  return {
    signal: controller.signal,
    get expired() { return expired && !userSignal?.aborted; },
    dispose() { clearTimeout(timer); userSignal?.removeEventListener("abort", onUserStop); },
  };
}
