/**
 * Compatibility barrel for `capabilityHub`.
 *
 * Initial-chunk modules (`HeaderNav.vue`, `useExtensionRuntime.ts`, `parseHelpers.ts`)
 * MUST import from `./extensionRelease` directly so `./media/executionPlanner`
 * stays strictly inside async chunks (`check-load-budget.mjs`).
 */
export * from "./extensionRelease";
export * from "./media/executionPlanner";
