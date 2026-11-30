# ADR 0001 — Command bar and tab switcher latency

Accepted on 2026-11-30 · Baseline: Cmdly 4.20.0 working tree

## Context

Users experienced delays at different points in the same keyboard workflow. Opening a bar could repeat script injection, pressing a preview key waited for an animation, and copying from the standalone palette kept its tab active for the lifetime of a toast. Large pastes also occupied the page's main thread, delaying the next key. To locate each cost, we measured bar creation, result availability, dismissal and tab activation separately.

## Decisions

| Interaction | Cause | Decision and behavior to preserve |
|---|---|---|
| Open, toggle and restore the overlay | Every toggle injected the full overlay bundle and initialized logging again. Concurrent tab events could overwrite each other's saved open state. | Install one controller per document. A custom shortcut in the top frame calls it directly once loaded. Browser commands message it and inject on demand. Serialize updates to saved state. On reload, verify the URL and target the matching document before restoring the overlay. [Overlay controller](../../src/content/overlay.ts) · [Injection](../../src/background/bar-service.ts) · [Restore logic](../../src/background/bar-state-service.ts) |
| Use Enter, Tab or Esc in a preview | The keycap animation deferred the action by 170 ms and replayed the key event. | Handle the original event immediately. The hint can animate independently. Esc still folds the preview, leaves a mode or dismisses the bar according to its current state. [Command bar](../../src/ui/command-bar.ts) |
| Copy from the standalone palette | After copying, the palette hid its panel but held focus for the 1.8 s toast. | After a successful copy, activate the previous tab and dismiss the palette. Show a generic copy confirmation where the destination accepts content scripts. Keep the sole real tab open and show its toast locally. [Palette actions](../../src/ui/command-bar.ts) · [Tab dismissal](../../src/background/bar-service.ts) |
| Paste structured data | Shipping YAML with the overlay increased startup cost. Multiple recognizers parsed the same input, and conversions ran before the user chose an output. | Load the packaged analysis module on first use and share the parsed value. At 8,192 UTF-16 code units, move analysis to a dedicated worker hosted by an extension frame. Produce formatted JSON or YAML on preview or copy. Replacing the input or closing the bar disposes of the outstanding analysis. If the worker fails to start within two seconds, local analysis can occupy the UI thread again. [Analysis lifecycle](../../src/ui/analysis.ts) · [Shared parsing](../../src/features/analysis.ts) |
| Show initial results and search while typing | The initial tab list waited for settings and the draft. Subsequent searches read settings repeatedly and waited for each enabled source in turn. | Prefetch recent tabs alongside the draft and settings. Cache settings per context and refresh on storage changes. Search independent sources concurrently, then merge in a stable order with URL deduplication. Show available tool rows immediately and bind a pending Enter to the current input. Prefetching can spend one empty search when a draft is restored. [Search](../../src/background/search-service.ts) · [Settings cache](../../src/shared/settings-repository.ts) · [Input handling](../../src/ui/command-bar.ts) |
| Switch tabs with a tap or hold | A quick tap fetched cards and screenshots to select one tab. Holding the shortcut delayed card titles until thumbnail data arrived. | A tap activates the previous tab in one background command. A hold displays titles first and requests thumbnails for visible cards only. Restrict thumbnail reads to regular tabs in the sender's window. Gate Ctrl tracking on the interception setting and preserve the order captured before Chrome briefly activates the neighbouring tab. [Switcher UI](../../src/content/switcher.ts) · [Background switcher](../../src/background/switcher-service.ts) |
| Open a new tab or navigate from the palette | The new-tab handler looked up the previous tab even on paths that always opened a palette. A pending navigation could leave the palette hidden indefinitely. | Look up the previous tab only when the new-tab fallback can use it. Finish palette navigation on tab updates or removal. Chrome can omit an update after HTTP 204, so also check pending navigation every 250 ms and release the wait after three seconds. Chrome still performs the initial tab activation for reserved Ctrl+Tab. [New-tab handling](../../src/background/bar-service.ts) · [Navigation](../../src/background/navigation-service.ts) |
| Open or close tabs with keep-open disabled | Routine tab events scheduled a populated snapshot of every normal window even in the default off mode. | Reconcile existing guard tabs at initialization and when the mode changes. While disabled, skip ordinary tab events and still clean up a guard that reappears. [Keep-open service](../../src/background/keep-open-service.ts) |

## Measured effects

Chrome for Testing 158.0.8127.88 on macOS, with temporary profiles and local fixture pages. The panel benchmark used a synthetic custom shortcut, disabled network suggestions and exercised 2, 30 and 100 tabs. Panel timings end at a DOM change. The next animation frame still arrived about every 17 ms.

| Scenario | Median before → after, ms | p95 before → after, ms |
|---|---:|---:|
| First open, 10 pairs of fresh profiles | 28.5 → 21.0 | 36.0 → 26.8 |
| Repeat open, 100 tabs | 5.6 → 2.4 | 7.8 → 2.9 |
| First result rows on repeat open, 100 tabs | 10.6 → 6.7 | 14.0 → 13.7 |
| Close with the same shortcut, 100 tabs | 3.6 → 0.7 | 4.7 → 1.0 |
| Collapse preview with Tab | 171.3 → <0.1 | 171.7 → 0.1 |
| Paste 136 KB of YAML → first formatting action available | 250.0 → 73.0 | 276.4 → 100.9 |
| Paste the same YAML → input cleared by Esc scheduled 10 ms later | 178.0 → 11.4 | 180.6 → 15.6 |
| Close an empty overlay with Esc, 100 tabs | 0.3 → 0.8 | 0.6 → 1.1 |
| Quick switch → tab activation, 100 tabs | 10.1 → 7.7 | 12.3 → 9.5 |
| Copy a calculator result → previous tab visible | 1812.9 → 16.7 | 1819.7 → 18.6 |

The repeat-open and first-row figures use 30 samples, each close shortcut uses 15, and each paste or preview case uses 12. Separate headless probes measured quick switching over 20 samples with synthetic thumbnails and palette copying over eight samples. Quick switching with two tabs showed mixed results across runs. In the simulated new-tab fallback, median overlay creation moved from 23.0 to 21.3 ms, within the observed variation.

## Verification

With `CHROME_PATH` pointing to Chrome for Testing, run the panel benchmark against each unpacked build using the same browser and machine. The default run covers repeat opens, preview keys and paste. The other modes cover newly loaded documents and a single fresh-profile startup sample. [Benchmark harness](../../scripts/perf.mjs)

```sh
npm run build
node scripts/perf.mjs dist
node scripts/perf.mjs dist --fresh
node scripts/perf.mjs dist --startup
```

The implementation passed `npm run check` (88 unit tests) and 37 browser checks. Regression coverage includes fullscreen Escape and focus restoration, tab order after Ctrl+Tab, reload with a draft, HTTP 204 recovery, and YAML conversion on pages with a strict CSP. The browser suite simulates the tab changes produced by native Chrome accelerators. [Browser checks](../../scripts/e2e.mjs)
