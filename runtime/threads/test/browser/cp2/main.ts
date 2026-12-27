const state: Record<string, unknown> = { done: false, phase: "spawn", error: null, results: null }
const win = window as unknown as Record<string, unknown>
win.__state = state
win.__results = null
const worker = new Worker("./coordinator.js", { type: "module" })
worker.onmessage = (event: MessageEvent) => {
  const data = event.data as Record<string, unknown>
  if (data.type === "done") {
    state.results = data.results
    state.done = true
    state.phase = "done"
    win.__results = data.results
  } else if (data.type === "progress") {
    state.phase = String(data.phase)
  } else if (data.type === "error") {
    state.error = data.error
    state.done = true
  }
}
worker.onerror = (event: ErrorEvent) => {
  state.error = event.message
  state.done = true
}
