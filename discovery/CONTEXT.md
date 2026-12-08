# discovery — contract

## Inputs

- Public primary sources: Google Business Profile API docs, policies and terms; FTC rule; Australian Spam Act and Privacy Act; platform price cards.
- Independent academic and field evidence.
- Public competitor pages and complaint corpora.
- The REA browser scenario and its captured artifact.

## Process

Research happens before implementation and is graded by evidence quality:

- **A** — primary source.
- **B** — independent peer-reviewed or natural experiment.
- **C** — vendor aggregate with a commercial interest.
- **D** — inferred or single anecdote; never used alone to justify a design.

Each finding ends with the decision it forces. A source that cannot be fetched is recorded as a limitation, not paraphrased from memory.

## Outputs

- [rea-scenario.json](rea-scenario.json) — reproducible REA capture scenario.
- [artifacts/gatherup-evidence.json](artifacts/gatherup-evidence.json) — 114 transactions, 342 events, 36 origins and 5.0 s of public GatherUp flow evidence captured with REA 7.0.0.
- The narrative, links and decisions in [../docs/discovery.md](../docs/discovery.md).

## Check

Every public claim in the narrative must carry a source URL, an access date and a grade. The artifact must be reproducible from the scenario without credentials. No customer data, cookies or authorization headers are committed. Bundle analysis that failed must remain documented as a limitation rather than silently omitted.
