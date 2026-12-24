# @hikae/ledger-core

Pure core shared by the local ledger agent and a host (the libghostty of ledger). No I/O, no cloud SDKs.

- `tiers`: ladder-based self-improving model routing (`seedFor`, `tierFor`, `evolve`).
- `stage`: Issue factory stage machine (`issueStage`, `IssueFactoryState`, `ISSUE_STAGES`). Since 0.5.0 the input is the
  stored factory state, not label names; a host that takes input as GitHub labels maps them to the fields first.
- `ports`: interfaces a host implements (`StateStore`, `Clock`).

Design: [docs/core-sdk.md](https://github.com/HikaruEgashira/ledger/blob/main/docs/core-sdk.md).
