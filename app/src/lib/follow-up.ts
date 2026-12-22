/** How long a wait on someone else runs before a worker looks again; tasks and parked PRs share it. */
export const FOLLOW_UP_MS = 2 * 86_400_000;
