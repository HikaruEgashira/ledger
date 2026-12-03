# @hikaruegashira/ledger-core

Pure core shared by the local ledger agent and the remote hikaevi host (the libghostty of ledger). No I/O, no cloud SDKs.

- `tiers`: ladder-based self-improving model routing (`seedFor`, `tierFor`, `evolve`).
- `stage`: Issue factory stage machine (`issueStage`, `ISSUE_STAGES`).
- `ports`: interfaces a host implements (`StateStore`, `Clock`).

Design: [docs/core-sdk.md](https://github.com/HikaruEgashira/ledger/blob/main/docs/core-sdk.md).
