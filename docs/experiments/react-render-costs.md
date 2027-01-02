# Does React cost anything in the interactions people actually use?

**No. Across ten recorded interactions not one commit passed 16 ms, and the heaviest single commit was 1.4 ms.** The long tasks during a slow area open belong to map shader compilation under the benchmark's software renderer, not to React. The only win worth taking was memoizing the Top areas shortlist, whose ranking averaged 3.5 ms per recomputation and peaked at 10.6 ms. Measured on 1 January 2027.

## The Question

[map-worker-replies.md](map-worker-replies.md) cut the cost of a round trip to the routing worker. That left the other side of the boundary unmeasured: when the app receives an answer and re-renders, how much does React itself add? Panel work has a reputation for being slow, and nobody had profiled it here.

## The Test

The app was run with React's profiling build – a temporary shim that aliases `react-dom/client` to `react-dom/profiling`, plus a harness patch that mounts a `Profiler` over each panel, neither of them committed – while a headless Chrome performed ten interactions, three repetitions each: opening and closing the workplace screen, typing a workplace (7 keystrokes), toggling buses on and off, choosing a typical-day mode, opening Top areas, and opening three areas. Alongside, the Chrome DevTools profiler recorded long tasks during area open and Top areas, on the benchmark's software renderer and on the machine's real GPU (the same launch with the SwiftShader flags removed).

## Results

| Interaction | Commits per rep | Actual time per rep | Heaviest commit |
| --- | ---: | ---: | ---: |
| Open workplace | 1 | 0.5 ms | 0.5 ms |
| Type a workplace | 7 | 2.0 ms | 0.7 ms |
| Close workplace | 2 | 0.6 ms | 0.5 ms |
| Buses off | 13 | 1.2 ms | 0.4 ms |
| Buses on | 13 | 1.5 ms | 0.4 ms |
| Typical-day mode | 13 | 1.0 ms | 0.4 ms |
| Open Top areas | 14 | 1.1 ms | 0.4 ms |
| Open area (each of 3) | 23 | 5.3–6.7 ms | 1.4 ms |

Every row is from the profiling build's own counters. Across the three runs the ten interactions produced 396 commits and 77.4 ms of actual rendering, and the number of commits over 16 ms was zero. The busiest components were the inspector card (47.9 ms of actual time), the control panel (17.8 ms) and the shortlist panel (7.3 ms) – but spread over so many small commits that none of them blocks a frame.

## The Long Tasks

Opening an area under the benchmark's software renderer (SwiftShader – the bench launches Chrome with `--use-angle=swiftshader`) produced long tasks of 73 ms and 169 ms in the first area open of the software-renderer capture; an earlier capture also recorded a 247 ms one. The DevTools profiler put the two measured tasks inside MapLibre's shader compilation – the samples land in the native `getShaderParameter` and `shaderSource` calls behind it – and the earlier 247 ms capture in `compileShader` and `linkProgram`; none of it in app code. The same interactions on the machine's real GPU produced no long task over 100 ms. One caveat: the real-GPU control predates [#259](https://github.com/IsaacCheng9/london-commute-map/pull/259), so it is worth re-running before leaning on it.

An idle lever: pre-compiling those shaders while the page is idle would move the cost off the first click on software renderers. It was never built or timed, so it stays an idea.

## Ideas Rejected With Numbers

- `useDeferredValue` and `useTransition` – there was nothing over 16 ms to defer.
- Virtualising the Top areas list – the panel that renders it totalled 7.3 ms of actual time across the three runs; the list is not the cost.
- A Context/memo/selector restructure – zero commits over 16 ms made this a solution without a problem.
- A StrictMode double-render audit – a development-only concern with no production number to chase.

## The Win Taken

Ranking the shortlist was timed twenty-five times during the sweep: it averaged 3.5 ms and its slowest was 6.9 ms, while a fuller trace of every recomputation caught one at 10.6 ms. The panel recomputed on nearly every commit around it, so memoizing the shortlist avoids that work on refreshes; the saving is the recomputation cost itself. It lives on its own branch, `perf/memoize-top-areas-shortlist`, rather than here.

## How to Repeat It

1. Alias `react-dom/client` to `react-dom/profiling` via a temporary shim, and mount a `Profiler` over each panel via a bench-harness patch – these harness edits are deliberately not in the repository.
2. Drive the ten interactions three times each with the bench's CDP launcher against live snapshot data, recording commit counts, actual times and per-component totals.
3. Separately, record long tasks during area open twice: once with the bench's software renderer and once with the same launch minus its SwiftShader flags, and attribute any long task with the DevTools CPU profiler.

## What This Doesn't Show

- The study covers the ten scripted interactions on desktop Chrome at 1280×800, on React 19.3.1; phones and their slower chips are unmeasured.
- The 19→36 ms regression in interaction time that the daily benchmark tracks predates all of this work and is being bisected separately – this study is not the answer to it.
- The real-GPU long-task control predates [#259](https://github.com/IsaacCheng9/london-commute-map/pull/259); the software-renderer numbers describe the benchmark's own environment, not any user's.
- The 247 ms figure comes from one capture; the two measured long tasks, 73 and 169 ms, are the ones with artifacts on disk.
