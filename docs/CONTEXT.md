# docs — contract

## Inputs

- Source behaviour and schema in [../src](../src).
- Test and benchmark evidence in [../tests](../tests) and [../bench](../bench).
- Primary-source research in [../discovery](../discovery).
- The positioning boundary in [../README.md](../README.md).

## Process

Every claim in these documents must name its evidence, its date or its limitation. Architecture describes what exists today, not an aspiration. The case study separates what was tested, what was measured and what is waiting on credentials or customers. External policy claims link to the primary source; vendor claims link to the public page and carry a grade in [discovery.md](discovery.md).

The voice is direct and specific: no “revolutionary”, no “seamless”, no implied customer results. A limitation is written beside the feature it affects.

## Outputs

- [architecture.md](architecture.md) — system design and decisions.
- [case-study.md](case-study.md) — the build narrative and evidence.
- [engineering-notes.md](engineering-notes.md) — defects that changed the design.
- [runbook.md](runbook.md) — local demo and production sequence.
- [demo.md](demo.md) — the five-minute offline walkthrough.
- [discovery.md](discovery.md), [compliance.md](compliance.md), [security.md](security.md).
- [benchmarks.md](benchmarks.md), [costs.md](costs.md), [comparison.md](comparison.md), [reviews.md](reviews.md).
- [index.html](index.html) — static landing page for GitHub Pages.

## Check

```bash
npm run docs:check
```

The checker walks every Markdown and HTML file, resolves relative links against the repository and fails on a missing target. External URLs are not fetched; they are cited and dated instead.
