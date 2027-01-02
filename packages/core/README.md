# @hikae/ledger-core

Pure core shared by the local ledger agent and a host (the libghostty of ledger). No I/O, no cloud SDKs.

- `tiers`: ladder-based self-improving model routing (`seedFor`, `tierFor`, `evolve`).
- `stage`: Issue factory stage machine (`issueStage`, `IssueFactoryState`, `ISSUE_STAGES`). Since 0.5.0 the input is the
  stored factory state, not label names; a host that takes input as GitHub labels maps them to the fields first.
- `ports`: interfaces a host implements (`StateStore`, `Clock`).

Design: [docs/core-sdk.md](https://github.com/HikaruEgashira/ledger/blob/main/docs/core-sdk.md).

## Web UI

Import the D3 charts, shared board, progress panel and decision controls from
`@hikae/ledger-core/dashboard`. For a browser without a bundler, serve the self-contained
`@hikae/ledger-core/dashboard-browser` ES module from the same origin. Both entry points use
the same implementation. Call `mountLedger` once to install the Chic light/dark styles and
navigation. Use `ledgerRequest` for finite text/JSON transfers. Streaming connections use
their own lifecycle. Hosts supply cards, avatar resolution and the answer callback.
