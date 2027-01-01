# タスク状態機械の形式検証

ledger とリモートの host のタスク状態機械を Lean 4 で証明しています。対象は Issue の段階 (`packages/core/src/stage.ts`)、リモートの host の Issue 1 件の lifecycle (dispatch、hold、再試行、検証)、PR 行の status (`packages/core/src/pr.ts`、リモートの host `src/ledger.ts`) です。証明は `formal/`、実行は `formal/check.sh` です。

## 何を約束するか

「どの Issue も必ず done になる」は無条件では偽です。オーナーが `factory:paused` を外さない、provider が永遠に拒否する、人が close する、オーナーの `done:<sha>` が毎回誤っている、のいずれでも done に届きません。そこで次の 2 つの公平性の仮定 (`formal/Formal/Liveness.lean` の `Fair`) を置き、その下で証明します。

- **F0 (quiescence)**: 進捗を戻す出来事は有限回しか起きない。対象は pause、provider の拒否 (`markRefusal`)、Triage からオーナーへの質問、オーナーの `done:<sha>` の検証失敗、reopen です。
- **F1 (responsiveness)**: 終端でない間は、いずれかの担当が必ずいつか 1 手進める。リモートの host では次の連言です。provider hold は `REFUSAL_PROBE_MS` (1 時間) 後に probe に変わる (`src/reconcile.ts` の `refusalState`)。queued の Issue は overdue / hourly の pass と `STALE_QUEUED` の sweep が再 dispatch する。dispatch された agent は workflow の deadline 内に終わる。human_required / backlog の Issue にはオーナーがいつか答える (retry、evidence、情報、close のいずれか)。

`formal/Axioms.lean` が各定理の依存を Lean 標準の `propext`、`Classical.choice`、`Quot.sound` に限ることを CI で確かめます。

## 仕様と定理

| # | 仕様 | 定理 | 根拠のコード |
|---|---|---|---|
| C1 | GitHub で closed のときに限り段階は completed / closed | `Formal.issueStage_terminal_iff` | `stage.ts` `issueStage` |
| C2 | open で完了の根拠 (`evidence`) があれば、hold があっても verifying | `Formal.evidence_verifying` | 同上 (フィールドの優先順) |
| C3 | open、`evidence` 無し、`paused`・`held`・`blocked`・`needs_info` のいずれかが有れば human_required | `Formal.hold_human_required` | 同上 |
| C4 | factory 自身の `held` は、人の `paused` と同じ段階になる | `Formal.held_reads_as_paused` | `stage.ts` `issueStage`、リモートの host `src/ledger.ts` `issueStageOf` |
| C5 | モデルの状態を板の段階に写すと `issueStage` と一致する | `Formal.Issue.stage_abstraction` | `stage.ts` `IssueFactoryState` |
| C6 | GitHub の native duplicate クローズは completed にならない | `Formal.duplicate_closed` | `stage.ts` `issueStage` |
| S1 | 終端 (done / closed) から factory の遷移は無い。出られるのは人の reopen だけ | `Formal.Issue.terminal_absorbing` | リモートの host `src/ledger.ts` `ISSUE_ACTIONS` の `reopened` |
| S2 | dispatch は `factory:paused` / `factory:held` と provider hold が無いときだけ | `Formal.Issue.holds_block_dispatch` | リモートの host `src/invoke.ts` `AGENT_KINDS` と `providerHold`、`src/reconcile.ts` `triageHold` |
| S2b | paused の Issue を Triage は queue に入れない | `Formal.Issue.pause_blocks_admission` | リモートの host `docs/labels.md` (外すと Triage が指名される) |
| S3 | done になるのは verifying から、`done:` の evidence があるときの検証だけ | `Formal.Issue.done_requires_evidence` | リモートの host `docs/labels.md` の `done:<sha>` / `done:pr-<N>` |
| S4 | 再試行は有界: attempts ≤ `REPAIR_ATTEMPTS`、retirements ≤ `MAX_RETIREMENTS`、progress の免除 ≤ `MAX_PROGRESS_RETIREMENTS`、手動 retry ≤ `MANUAL_RETRY_LIMIT` | `Formal.Issue.step_inv` (`Inv`) | リモートの host `scripts/reconcile-continuing-row.ts`、`scripts/intake-apply-plan.ts` |
| S5 | closed に入るのは明示の close (Triage の not planned、人の close) だけ | `Formal.Issue.closed_only_by_close` | リモートの host `scripts/intake-apply-plan.ts`、`scripts/reconcile-continuing-row.ts` |
| S6 | 不変条件を満たす非終端状態では、close でも撹乱でもない遷移が常に 1 つ以上ある (deadlock しない) | `Formal.Issue.progress_enabled` | — |
| L0 | 撹乱でない遷移は rank を真に減らす | `Formal.Issue.rank_decreases` | — |
| L1 | F0 ∧ F1 の下で、どの時点からでも終端に到達する | `Formal.Issue.eventually_terminal`、`eventually_terminal_from` | — |
| L2 | F0 ∧ F1 の下で、いずれ終端に留まり続ける | `Formal.Issue.eventually_always_terminal` | — |
| L3 | F0 ∧ F1 の下で、誰も close しなければ done に到達し留まる | `Formal.Issue.reaches_done_unless_closed` | — |
| L4 | 新しい Issue (`init`) は L1–L3 の前提を満たす | `Formal.Issue.fresh_issue_reaches_done` | — |
| R1 | 同じ fingerprint の再発は、chain の中でラダーを真に上がるだけで下がらない | `Formal.Ladder.recur_monotone` | リモートの host の `scripts/model_tier.ts` の `routeFor` と `src/recurrence.ts` の `recurrenceRoute` |
| R2 | ラダー上の段から、どの遷移でもラダーの外に出ない | `Formal.Ladder.step_bounded` | 同上 |
| R3 | 最下段から始めた chain は、直らない再発 `len` 回で人へのエスカレーションに着く。chain は done か人のどちらかで終わる | `Formal.Ladder.run_recurs`、`chain_terminates` | 同上 |
| R4 | 最下段への reset は検証済みの done の後だけ | `Formal.Ladder.reset_only_after_done` | 同上 |
| R5 | 人にエスカレーションした chain は dispatch されず、再発しても人のまま | `Formal.Ladder.human_not_dispatched`、`human_absorbs_recur` | 同上 (dispatch 停止、held、#decide) |
| D1 | リリース待ち 7 日・監視期間後 3 日は調査の目安。復旧中は期限なし | `Formal.Pr.delivery_window`、`Formal.Pr.delivery_bounded`、`Formal.Pr.recovery_active` | `deliveryctl.ts` `timeoutReason` |
| P1 | active と終端 (completed、closed、delivery_abandoned) の status は交わらない | `Formal.Pr.terminal_not_active` | `pr.ts` |
| P2 | pre-merge の status はすべて active | `Formal.Pr.pre_merge_active` | `pr.ts` `PRE_MERGE` |
| P3 | レビューの判断は pre-merge の status にだけ着地する (承認は merge ではない) | `Formal.Pr.decisions_pre_merge` | リモートの host `scripts/review-decision.ts` `DECISIONS` |
| P4 | release 待ちの status は merge 後 | `Formal.Pr.release_waiting_post_merge` | `src/ledger.ts` `RELEASE_WAITING` |
| P5 | invalidation は merge 後や終端の行を戻さない | `Formal.Pr.invalidation_keeps_post_merge` | `pr.ts` `invalidate`、リモートの host `src/ledger.ts` |
| P6 | release 待ちの行は deploy が merge を含むか `RELEASE_TIMEOUT_HOURS` を過ぎれば必ず完了する | `Formal.Pr.release_completes` | `scripts/review-sweep.ts` `RELEASE_TIMEOUT_HOURS` |
| P7 | deploy の signal が無ければ `RELEASE_TIMEOUT_HOURS` まで完了しない | `Formal.Pr.release_not_early` | 同上 |
| RQ1 | どのツールからでも有効な required の依頼がある PR は、他の人のレビュー済みを理由に外れない | `Formal.Review.required_admitted` | `review-request.ts` `admitted` |
| URL1 | 本人が指定した組織内の open・非 draft の PR は、未登録か、[受け付け対象の状態](review-state-machine.md) で前回の本人依頼（担当外なら判定も）より新しい依頼の場合に直接の required 依頼として取り込む | `Formal.Review.user_intake_exact` | `intakectl.ts` `commandAdd`、`intakeRecord` |
| RQ2 | required の依頼がある PR は結論（approve / request-changes）なしの hold で終われない | `Formal.Review.required_needs_verdict` | `review-request.ts` `isRequested`、`queue.ts` silent hold |
| RQ18 | CI 未完了だけなら承認も修正要求もせず、依頼を追跡する | `Formal.Review.pending_only_waits` | `SKILL.md` Requested vs unrequested、`lib/run-budget.ts` の `runGate` |
| RQ19 | required の依頼で他の検査が未完了でも CI の失敗が確定すれば request-changes で修正を依頼する | `Formal.Review.ci_failed_requests_changes` | 同上 |
| SC5 | 依頼された PR は scope の除外設定（exclude_repo_patterns など）で落ちない | `Formal.Review.requested_not_excluded` | `review-target.ts` `requestedExcluded` |
| RQ24 | 未登録の依頼がなく、対象が 1 件以上あり、全 PR に確認済みの結論か終了状態があるときだけ依頼を返す | `Formal.Review.task_settled_iff` | `task-reviews.ts` の `reviewVerdict`、`tasks.ts` の `settleReviews` |
| RQ20 | 結論後に再依頼（黄色に戻る）された行は queued に戻る | `Formal.Review.rerequest_reopens` | `task-reviews.ts` `reopenOnRequest`、`review-requests.ts` REQUEST_ADDED |
| RQ20a | 再依頼の直前の世代の判定は無効 | `Formal.Review.old_decision_invalid` | `core.ts` `currentGeneration`、`deployments.ts` `verifiedStage` |
| J4 | 担当外と判定した後に自分への直接依頼が来た行は candidate に戻り、判定し直す | `Formal.Pr.dismissed_rejudged` | `pr.ts` `rejudge`、`review-requests.ts` `statusOnRequest` |
| J5 | 依頼を見たうえでの担当外判定と、他の status は変わらない | `Formal.Pr.rejudge_only_stale_dismissal` | 同上 |
| RQ21 | 再依頼で merged / closed は戻らない | `Formal.Review.rerequest_keeps_finished` | 同上 |
| RQ20b | 同期が依頼の消滅を観測しなくても、結論後に GitHub で依頼中なら queued に戻る | `Formal.Review.rerequest_reopens` | `review-requests.ts` REQUEST_READDED |
| RQ23 | host が config `approval_gated_checks` で指定した承認待ちチェックは、何を指定しても CI 失敗にならず、それ以外の失敗はすべて残る | `Formal.Review.ciFailures_iff`, `approval_gated_never_fails` | `review-gate.ts` `approvalGated` / `blockingChecks` |
| RQ22 | 結論なしの clean exit で exhausted になった依頼レビューは復旧後に再試行される | `Formal.Review.requested_exhausted_revives` | `queue.ts` `revivable` |
| RQ3 | 依頼の source は名前にすぎず、付け替えても依頼の強さとスコープは変わらない | `Formal.Review.source_irrelevant` | `review-request.ts` `isRequested`、`scopeOf` |
| RQ4 | 取り下げられた依頼と optional の拾い上げは結論を要求しない | `Formal.Review.inactive_or_optional_not_requested` | 同上 |
| RQ5 | bot が作った PR は他の人のレビューで外れない | `Formal.Review.bot_author_not_taken` | `review-request.ts` `takenByOther` |
| RQ6 | 他の人の承認後も REVIEW_REQUIRED の PR は外れない | `Formal.Review.review_required_not_taken` | 同上 |
| RQ7 | 他の人のレビューがなければ PR は外れない | `Formal.Review.unreviewed_admitted` | `review-request.ts` `admitted` |
| RQ8 | 結論が必要なのは、有効かつ required の依頼があるときに限る（同値） | `Formal.Review.requested_iff` | `review-request.ts` `isRequested` |
| RQ9 | スコープが direct になるのは、有効な依頼のどれもスコープを持たないときに限る（同値） | `Formal.Review.scopeOf_none_iff` | `review-request.ts` `scopeOf` |
| RQ10 | direct 以外のスコープは必ず有効な依頼のどれかから来る | `Formal.Review.scopeOf_some_mem` | 同上 |
| RQ11 | 現在の設定で owned の scope に属する PR は他者のレビューで外れない。それ以外は、依頼がなく、人のレビューがあり、bot 作成でなく、追加承認待ちでないときに限り外れる（同値） | `Formal.Review.admitted_false_iff`、`Formal.Review.owned_admitted`、`Formal.Review.configured_owned_admitted` | `review-request.ts` `ownedReview`、`admitted`、`takenByOther` |
| RQ12 | 他の人のレビュー扱いになるのは、人間（作者・自分・bot 以外）の approve / request changes / comment に限る（同値） | `Formal.Review.peers_reviewed_iff` | `review-request.ts` `peers` |
| RQ13 | 作者・自分・bot のレビューだけでは PR は外れない | `Formal.Review.non_human_reviews_never_take` | 同上 |
| RQ14 | 行が結論を要求するのは、GitHub の依頼が有効、タスクからの依頼、他ツールの required 依頼のいずれかのときに限り、poller の拾い上げは要求しない（等式） | `Formal.Review.row_requested_iff` | `review-request.ts` `reviewRequests` |
| RQ15 | 結論を負う run は、きれいに終了しても done にならず再試行される | `Formal.Review.owed_never_settles` | `review-request.ts` `holdSettles`、`queue.ts` `plan` |
| RQ16 | 他の人間のレビュー扱いになるのは、ログインが空でなく、作者でも自分（大文字小文字を無視）でも bot でもないときに限る（同値） | `Formal.Review.whoOf_human_iff` | `review-request.ts` `whoOf`、`isBotLogin` |
| RQ17 | 自分・作者・bot のログインのレビューだけでは PR は外れない | `Formal.Review.non_human_logins_never_take` | `review-request.ts` `peers` |
| SC1 | repo の glob の `*` は `/` を含まない文字列にちょうど一致する | `Formal.Review.star_iff` | `review-target.ts` `repoExcluder` |
| SC2 | direct の行（どのツールの依頼でも）はスコープ設定で外れない | `Formal.Review.direct_kept` | `review-target.ts` `scopeExcluded` |
| SC3 | 設定から消えたスコープの行は、他のスコープが設定されている限り外れる | `Formal.Review.removed_scope` | 同上 |
| SC4 | 設定済みスコープで外れるのは、除外 repo・リスト外 repo・期限切れのときに限る（同値） | `Formal.Review.known_scope_iff` | 同上 |
| T1 | draft はレビューも検証もされず、ready になれば draft でない場合と同じ判定に戻る | `Formal.Review.draft_never_target`、`ready_same_as_nondraft` | `review-target.ts` `targetKind` |
| T2 | レビューするのは、queued・スコープ内・ready・admitted で、head が承認済みで確定していない PR に限る（同値） | `Formal.Review.review_iff` | 同上 |
| T3 | 検証するのは、スコープ内・ready で承認の検証待ちの行に限る（同値） | `Formal.Review.verify_iff` | 同上 |
| T4 | 書き込みが拒否された・結果不明の承認はレビューを止めない | `Formal.Review.unlanded_reviewed` | `review-target.ts` `targetFacts` |
| T5 | どのツールからでも依頼された queued の PR は、他の人のレビューにかかわらずレビューされる | `Formal.Review.requested_reviewed` | `review-target.ts` `targetKind`、`review-request.ts` `admitted` |
| G1 | PR を blocked にできるのは required ゲートだけで、失敗か provider が答えられないときに限る（同値） | `Formal.Gate.blocked_iff` | `review-gate.ts` `decideGates` |
| G2 | 答えた・失敗した・答えられない advisory ゲート（review agent）は判定を変えない | `Formal.Gate.advisory_settled_ignored` | `review-gate.ts` `effective` |
| G3 | required ゲートがすべて pass なら、advisory ゲートがどんな状態で止まっていても、タイムアウト後は必ず go になる | `Formal.Gate.goes_after_timeout` | `review-gate.ts` `effective`、`decideGates`、`reviewctl/core.ts` `evaluate`、`queue.ts` `ciKey` |
| G4 | pending の required ゲートがある限り go にならない | `Formal.Gate.required_pending_not_go` | `review-gate.ts` `decideGates` |
| G5 | 判定はゲートの source を読まないので、どの provider も同じ形で入る | `Formal.Gate.source_irrelevant` | 同上 |
| G6 | 合成（stack）は全メンバーが go のときに限り go | `Formal.Gate.compose_go_iff` | `review-gate.ts` `composeDecisions` |
| G7 | stack は top から、default branch を根とする一直線で、全メンバーが go のときに限り扱う（同値） | `Formal.Gate.stack_iff` | `review-gate.ts` `stackDecision`、`authored-prs.ts` `stackPlan` |
| GR1 | 返信を負うメンバーは閉じない。返信義務は、自分に依頼があった会話（system of record でも keyword でも watched でもない）にだけ生じる。読んだスレッドに自分宛ての依頼がなければ義務を外す | `Formal.Group.step_inv` | `tasks.ts` `settleMembers`、`owesReply`、`askedOfMe`、`releaseUnasked`、`closeBlocker`、`merge` |
| GR2 | primary へのまとめは、依頼のあった会話を閉じず、返信を負わせて結果待ちにする | `Formal.Group.group_owes_conversation` | `tasks.ts` `settleMembers` |
| GR3 | 返信義務を消せるのは、解決の根拠と元のスレッドへの返信の permalink を記録したときだけ | `Formal.Group.discharge_only_by_reply`、`run_discharge` | `tasks.ts` `applyReply`、`closeBlocker` |
| GR4 | primary（チケット）を閉じられるのは、全メンバーへの返信が済んだ後だけ | `Formal.Group.primary_done_needs_replies` | `tasks.ts` `closeBlocker` |
| GR5 | スレッドの新しい発言は triage に戻すが返信義務は残す | `Formal.Group.activity_keeps_owes` | `tasks.ts` `merge` |
| GR6 | 指定した全 PR の merge を GitHub で確認する。PR がない場合は解決の根拠を `--note` に記録する | `Formal.Group.fulfilled_only_by_evidence` | `tasks.ts` `applyReply` (`gh pr view`) |
| GR7 | 解決の根拠があれば、返信は常に可能（返信義務の timer は primary を起こす） | `Formal.Group.reply_enabled` | `tasks.ts` `taskTargets` |
| RC1 | 障害後どんな状態のエントリでも、世界にまだある target は sync 後に必ずエントリを持つ（仕事を失わない） | `Formal.Reconcile.tracked` | `reconcile.ts` `reconcileJob`、`freshJob` |
| RC2 | target が消えたエントリは、worker が生きていない限り消える | `Formal.Reconcile.vanished` | 同上 |
| RC3 | 自己安定化: 障害でどんな状態に残ったエントリも、世界の head が変わるか、自分のレビュー以外の活動・CI が変わったら、新規に作るのと同じエントリになる | `Formal.Reconcile.converges` | 同上 |
| RC4 | 死んだ worker が running のまま残ることはない | `Formal.Reconcile.dead_not_running` | 同上 |
| RC5 | 結論を負うレビューは、どんな状態から来ても done で閉じない | `Formal.Reconcile.owed_not_done` | 同上、`holdSettles` |
| RC6 | 照合は予算を使わない（attempts が増えるのは開始時だけ） | `Formal.Reconcile.attempts_not_grow` | 同上 |
| RC7 | 未復旧のエラー群は調査が正常終了しても待機か試行上限になり、完了にはならない | `Formal.Reconcile.unresolved_triage_not_done` | `queue.ts` の `plan`、`error-triage.test.ts` |
| A1 | draft の自分の PR は常に draft と分類され、作者の番になる | `Formal.Authored.draft_authors_turn` | `authored.ts` `classify`、`ball` |
| A2 | merge 可能なのは、draft でなく、conflict がなく、GitHub が branch protection（CODEOWNERS・必要承認数を含む）を満たすと判定したときに限る（同値） | `Formal.Authored.mergeable_iff` | 同上 |
| A3 | GitHub が通していない間、承認でないレビューへの応答は他の待ちより先に作者の番になる | `Formal.Authored.unanswered_review_authors_turn` | 同上 |
| CI1 | 新形式の抑制は head・検査名・実行識別子がすべて一致する失敗だけに適用する | `Formal.Authored.new_failure_visible` | `authored-prs.ts` `checkSummary`、`suppressCi` |
| A4 | 優先する阻害要因がなく、CI が実行中でもなく、レビュー依頼も有効な承認もなければ `needs_reviewer` に分類する（CI が実行中ならレビュー依頼の有無によらず `waiting_ci`） | `Formal.Authored.needs_reviewer` | 同上 |
| A5 | draft のメンバーがいる stack は扱わない | `Formal.Authored.draft_member_holds_stack` | `authored.ts` `classify`、`review-gate.ts` `stackDecision` |
| K1 | GitHub の base/head がどんな状態（循環・分岐・付け替え）でも、stack の鎖は元の PR を含み、重複がなく、各メンバーが前のメンバーの上に積まれている | `Formal.Authored.stackOf_sound` | `review-gate.ts` `stackOf` |
| E1 | 承認するのは、新しい証拠が承認し、ready で merge 可能（計算済み）、必須ゲートが失敗も pending もなく、変更要求・blocking 指摘・未解決スレッドがないときに限る（同値） | `Formal.Action.approve_iff` | `review-action.ts` `reviewAction`、`reviewctl/core.ts` `evaluate` |
| E2 | request-changes は CI の言い直しにならない（証拠・有効な変更要求・blocking 指摘のどれかが要る） | `Formal.Action.changes_not_from_ci` | 同上 |
| E3 | `wait_ci` は、証拠の verdict によらず、CI か UNKNOWN の mergeability だけが残るときに限る | `Formal.Action.wait_only_ci` | 同上 |
| E4 | 証拠がない・別の head・未来・古いときは必ず review に戻る | `Formal.Action.bad_evidence_reviews` | 同上 |
| E5 | draft は承認されない | `Formal.Action.draft_never_approved` | 同上 |
| E6 | incident coordination は証拠が健全なら必ず strong runner へエスカレーションする | `Formal.Action.incident_escalates` | 同上 |
| E7 | `UNSTABLE` が判定を妨げるのは、必須の check が失敗・実行中か、緑でない check が 1 つもないときに限る（同値） | `Formal.Action.unstable_blocks_iff` | `review-action.ts` `mergeBlocks`、`reviewctl/core.ts` `evaluate` |
| E8 | 赤いのが判定を妨げない check だけなら、健全な証拠の承認は承認になる | `Formal.Action.gated_red_approves` | 同上 |
| ST1 | 待機中の job を起動できるのは、どの停止理由も効いていないときに限る（同値）。停止理由は job ごとに 9 個、ホスト全体で 3 個がすべてである | `Formal.Start.start_iff`、`Formal.Start.host_iff` | `start.ts` `startHold`、`hostHold`、`queue.ts` `tick`、`plan` |
| ST2 | 効いている停止理由がすべて時刻 d までに終わるなら、d 以降は起動できる | `Formal.Start.start_bounded` | 同上 |
| ST3 | 前回の起動より後に人の動きがあれば、CI 待ち以外の起動ブレーキは効かない | `Formal.Start.trigger_lifts` | `start.ts` `startHold`、`run-budget.ts` `runBrakes` |
| ST4 | 引き継ぎでない job は、本来の runner に残量がある限り、利用上限を待たない | `Formal.Start.limit_never_blocks` | `start.ts` `runsEscalated`、`queue.ts` `ownRunner` |
| ST5 | runner が使える依頼レビューは、policy の最長のブレーキ（既定では変化のない入力の 16 時間）以内に起動できる | `Formal.Start.owed_review_starts`、`Formal.Start.unchanged_bounded` | `run-budget.ts` `runBrakes`、`start.ts` `unchangedHold` |
| ST6 | 先頭のレビューは、空きがあれば他の kind の実行数によらず起動し、起動数は空きを超えない | `Formal.Start.first_review_starts`、`Formal.Start.slots_bound` | `start.ts` `pickStarts` |
| ST7 | 試行を使い切った依頼レビューは、再開の上限までは他の job の成功で再開する | `Formal.Start.owed_review_revives` | `start.ts` `revivable` |

### 自律性（必須仕様、現状は違反）

human が介入しないと done に届かない仕様は禁止です。次の定理は、現状のモデルがこの仕様に違反していることを示す反例です。コードから違反を取り除いたら、それぞれを肯定形（agent と system の event だけで、どの run も done に届く）に置き換えます。

| ID | 違反 | 定理 | コード |
|---|---|---|---|
| AU1 | human phase では agent の event で phase が動かず、owner を待つ | `Formal.Issue.gap_human_phase_stuck`、`Formal.Issue.gap_human_closed` | host `src/ledger.ts` owner answers、Triage の質問 |
| AU2 | backlog phase も owner を待つ（MAX_RETIREMENTS の後の `fail` から入る） | `Formal.Issue.gap_backlog_stuck` | host `scripts/intake-apply-plan.ts` backlog |
| AU3 | triage から agent だけの run で、done に届かない状態に入れる | `Formal.Issue.gap_no_autonomous_done` | 同上 |

タスク台帳では、新しい発言を検知すると未回答の質問と選択肢を残し、最後の発言から QUIET_MS 後に担当が読み直します。質問や選択肢が変わった場合も回数をリセットします。同じ質問を繰り返しても期限は延びません。最初の再確認では担当が優先度・重要度を評価します。明示的な `check` で残した後は、通知を増やさず、変化のない再確認の間隔を最大 16 日まで延ばします。終了には解決の証拠か明示した理由が必要です。関連タスクの apply 確認が残る間は主タスクも閉じません。評価の記録がない旧行は初回から数え直します。

| ID | 仕様 | 定理 | コード |
|---|---|---|---|
| AU4a | 新着・質問変更の直後は自動で数えたり終了したりできない | `Formal.Task.refresh_needs_worker` | `tasks.ts` `merge`、`dispatchQuestion`、`quietRecheck` |
| AU4 | 期限だけでは終了せず、終了の根拠を記録する | `Formal.Task.close_documented`、`Formal.Task.linked_open` | `tasks.ts` `quietRecheck`、`record` |
| AU5 | human を待つタスクには常に agent のステップがある | `Formal.Task.human_has_step` | `tasks.ts` `recheckDue` |
| AU6 | ステップがないのは done だけ | `Formal.Task.stuck_only_done` | 同上 |

### 依頼レビューの停止（必須仕様、現状は違反）

依頼レビューが動かないまま止まる仕様は禁止です。次の定理は残っている違反の反例です。

| ID | 違反 | 定理 | コード |
|---|---|---|---|
| ST8 | 引き継いだ判断は、本来の runner に残量があっても escalate runner の利用上限を待つ | `Formal.Start.gap_handoff_waits` | `start.ts` `runsEscalated` |
| ST9 | 再開の上限を使い切った依頼レビューは、PR か CI が動くまで止まる | `Formal.Start.gap_spent_review_stays` | `start.ts` `revivable` |

## 証明の要点

Issue 1 件の状態は `formal/Formal/Issue.lean` の `St` (phase、attempts、retirements、progress、manual、provider hold、paused、evidence、evidence の出所) です。遷移 `apply` の 19 個の event はそれぞれコードの 1 手に対応し、対応はファイル冒頭の表にあります。

liveness は rank 関数で示します。rank は (残りの手動 retry、残りの再投入、残りの progress 免除、残りの attempts、phase、provider hold、pause) の辞書式順を 1 つの自然数に詰めたもので、終端で 0 です。撹乱でない遷移はすべて rank を真に減らし (L0)、F0 の後は rank が増えません。F1 で遷移が起き続けるので、自然数の rank は無限には減れず、終端に届きます。

## モデルとコードの結び付け (conformance)

`formal/Conformance.lean` がモデルの事実を `formal/conformance/model.json` に出力します。CI は 2 段で突き合わせます。

1. 証明 ↔ golden: `formal/check.sh` が `model.json` を再生成し、commit 済みのものと違えば失敗します。
2. golden ↔ コード: ledger では `formal/conformance/check-core.ts` が `@hikae/ledger-core` の `issueStage` を、保存状態のフィールド (`intake` の 4 値と 7 個の真偽値) の全組み合わせ × state × state_reason (4096 行) で評価して表を比べ、status の語彙と hold ラベルも比べます。リモートの host では `tests/formal-conformance.test.ts` が `issueStage`、再試行の上限、`REFUSAL_PROBE_MS`、`AGENT_KINDS`、`DECISIONS`、`RELEASE_WAITING`、`RELEASE_TIMEOUT_HOURS` などを `model.json` と比べます。保存済みの状態は `issueStageOf` の優先順位を別に検査します。CI では `scripts/refresh-formal-fixture.ts` が示す `@hikae/ledger-core` のリリースタグ `core-v<version>` の `formal/conformance/model.json` と fixture の一致を確かめます。

## 検証していないこと

- 再発ラダー (R1–R5) は任意の有限ラダーで成り立つ定理です。`RECURRENCE_LADDER` はリモートの host の `src/modelTiers.json` の表 (haiku/high から mythos/high まで 8 段) と同じで、opus/low と mythos/low の間の段は opus/high の 1 段です。リモートの host の conformance test がこの表とコードの表を比べます。

- 遷移そのもの (`apply`) はコードから手で写したモデルです。conformance が機械的に比べるのは段階の分類関数、定数、status の語彙だけで、`scripts/reconcile-continuing-row.ts` や `scripts/intake-apply-plan.ts` の分岐が `fail` と同じ順に判断することは読んで確かめたものです。
- 1 Issue ずつのモデルです。repository の lock、`MAX_OPEN_REPAIR_PRS`、複数 Issue の公平な順番、provider hold の共有は扱いません。F1 の「いつか dispatch される」がそれを仮定しています。
- `factory:retry` はリモートの host では `repositoryHolds` を通らず、一度だけの許可として hold を越えて observe に届きます。モデルの `ownerRetry` は queued に戻すだけで、その後の dispatch は S2 の hold に従います。
- `lower` は ASCII の小文字化です。JavaScript の `toLowerCase` とは ASCII の外で違いえます。
- レビュー依頼・ゲート・targets で、conformance が入力の全域を比べるのは `takenByOther` (16)、`holdSettles` (4)、`scopeExcluded` (128)、`targetKind` (480) です。`decideGates` は長さ 2 以下のゲート列 (601)、`composeDecisions` は長さ 3 以下 (40)、`stackDecision` は 416 通り、`whoOf` は 15 ログイン × 2 作者、glob は 7 パターン × 9 repo、`peers` は 1684 通り、`reviewRequests` は 96 行、`targetFacts` は 480 行の実際の ledger 行で比べます。任意長・任意文字列での一般性は Lean の同値定理が担います。
- 照合の範囲外として次が残ります。check から gate への変換（`blockingChecks`）は、check で表せる状態（unavailable 以外）だけを比べます。GitHub の check run から check への変換（`normalizeChecks`）は範囲外です。承認待ちの期限切れによる CANCELLED は failure ではなく pending に写します（verdict がまだない run なので）。Environment の承認（`reviewctl/deployments.ts`）は status・label・retry を書かないため、モデルの Event にはなりません。`classify` は 7560 通り、`stackOf` は 3 ノードまでの全グラフ（2358 本の鎖）で比べます。`stackOf` の Lean モデルは各方向 |all| 歩で止めます。コードは重複検出で止まり、毎歩で新しいメンバーを足すので同じ歩数で止まります。repository の一致による絞り込みは照合では 1 repo に固定しています。`evaluate` の分岐は `reviewAction` に移し、12288 通りすべてを照合します。facts の読み取り（証拠の鮮度の時刻比較、スレッドの件数、blocking 指摘の数え方）と理由の文字列は `reviewctl` 側に残ります。glob とログイン・repo の小文字化は、コードもモデルも ASCII だけを小文字にします（`asciiLower`、`Char.toLower`）。照合の語彙には非 ASCII のログインと repo も含めています。
- 照合 (RC1–RC6) は 1 URL ずつのモデルで、全エントリ状態 6144 通り × 観測 3 通りを実コードと比べます。起動の判定は `Formal/Start.lean` が扱い、`startHold` は 2048 通り、`pickStarts` は 605 通りを照合します。authored の done は同じキーで次の sync に再試行へ戻すので、冪等性は成り立たず、証明していません。
- すべての状態をモデル化することが仕様です。queue で未達なのは、worker の終了の分類 (`recordExit`: 利用上限、設定不備、引き継ぎ、認証失敗、再開)、delivery の再確認 (`plan`)、新しい依頼による job の置き換え (`plan`)、各停止時刻の読み取り (`runBrakes`、`providerHolds`) です。ST5 は停止時刻が policy の範囲に収まることを仮定しています。
- PR の status 遷移の liveness は release 待ちの完了 (P6) だけです。レビュー中の行が終端に届くことは証明していません。
- Lean の native binary は macOS 27 の dyld で起動しないため、`Conformance.lean` は `lean --run` で実行します。

## 保守

検証の対象と sync commit は [`formal/coverage.json`](../formal/coverage.json) が正本で、`formal/check.sh` が実在を確かめます。コードを変えたら [`.claude/skills/verify-task-state-machine`](../.claude/skills/verify-task-state-machine/SKILL.md) に従って確かめます。検証を通さずに入った変更をまとめて追いつかせるときは [`.claude/skills/maintain-task-state-machine-verification`](../.claude/skills/maintain-task-state-machine-verification/SKILL.md) を使います。
