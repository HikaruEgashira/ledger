import Formal
-- CI fails if any theorem below depends on an axiom other than Lean's propext, Classical.choice, Quot.sound.
#print axioms Formal.issueStage_terminal_iff
#print axioms Formal.done_label_verifying
#print axioms Formal.paused_human_required
#print axioms Formal.held_reads_as_paused
#print axioms Formal.Issue.step_inv
#print axioms Formal.Issue.terminal_absorbing
#print axioms Formal.Issue.holds_block_dispatch
#print axioms Formal.Issue.pause_blocks_admission
#print axioms Formal.Issue.done_requires_evidence
#print axioms Formal.Issue.closed_only_by_close
#print axioms Formal.Issue.progress_enabled
#print axioms Formal.Issue.stage_abstraction
#print axioms Formal.Issue.rank_decreases
#print axioms Formal.Issue.eventually_terminal
#print axioms Formal.Issue.eventually_always_terminal
#print axioms Formal.Issue.reaches_done_unless_closed
#print axioms Formal.Issue.fresh_issue_reaches_done
#print axioms Formal.Pr.terminal_not_active
#print axioms Formal.Pr.pre_merge_active
#print axioms Formal.Pr.decisions_pre_merge
#print axioms Formal.Pr.release_waiting_post_merge
#print axioms Formal.Pr.invalidation_keeps_post_merge
#print axioms Formal.Pr.release_completes
#print axioms Formal.Pr.release_not_early
