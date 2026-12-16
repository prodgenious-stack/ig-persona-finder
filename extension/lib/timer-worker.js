// Timers in a dedicated worker aren't subject to Chrome's background-tab throttling,
// so a hidden dashboard keeps its 4-9s pacing instead of slowing to once a minute.
onmessage = (e) => setTimeout(() => postMessage(e.data.id), e.data.ms);
