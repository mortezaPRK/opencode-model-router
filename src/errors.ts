/** Failures of this provider or account. The same request can succeed at another one. */
const PROVIDER_FAILURES = new Set([
  "provider.rate-limit",
  "provider.quota",
  "provider.auth",
  "provider.internal",
  "provider.unknown",
  "provider.invalid-output",
  "provider.transport",
  "provider.timeout",
  "provider.chatgpt-limit",
  "provider.chatgpt-workspace-limit",
  "provider.go-access",
  "provider.go-active",
  "provider.go-limit",
  "provider.free-limit",
  "provider.budget-limit",
  "provider.model-budget-limit",
]);

/** Failures of the request itself. Another provider would refuse it too, or should not be used to get around it. */
const REQUEST_FAILURES = new Set([
  "provider.invalid-request",
  "provider.content-filter",
  "provider.unsupported-operation",
]);

/** Whether to try the next target. `retryable` is OpenCode's own decision and settles types this list doesn't know. */
export function shouldSwitch(
  error: { readonly type: string; readonly status?: number | undefined },
  retryable: boolean,
) {
  if (PROVIDER_FAILURES.has(error.type)) return true;
  // A 404 is typed as an invalid request, but means this provider doesn't serve the model.
  if (REQUEST_FAILURES.has(error.type))
    return error.type === "provider.invalid-request" && error.status === 404;
  return retryable;
}
