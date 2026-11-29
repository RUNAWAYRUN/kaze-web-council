# Provider maintenance

Create one JSON-compatible YAML file per site. `id` matches the filename. `entry` is the official HTTPS page. `composer`, `send`, `answer`, `stop`, and `login` are CSS selectors. Scope `answer` to ordered, visible assistant reply bodies. Keep task cards and the surrounding conversation UI out of the selector. Prefer product identifiers or stable semantic attributes. Measure change on the exact text of the last new element against the pre-submit answer count and tail. `complete` can select an ancestor of the current reply that the site explicitly marks complete. A site that replaces or virtualizes the previous replies can yield `unconfirmed` or `failed` until it gets a dedicated adapter.

For a shared conversation with message IDs, use `turn.item`, `turn.user`, and `turn.id` to identify message wrappers, user-message wrappers, and the ID attribute. The driver looks for the new user message matching the submitted text, then scopes assistant reply bodies between that wrapper and the next user message. Muse uses this mode because its existing conversation loads asynchronously.

Set `isolated` to true when opening the entry creates a new conversation. Set `consent` to a short explanation of persistent account side effects for a shared conversation. `input: fill` uses Kaze's standard text input. `input: cdp` uses Kaze's focused input command for editors that need it. `click: input` uses Kaze's regular button action and `click: dom` is for a verified DOM-click workflow. Both are Kaze operations. A site with a multi-step journey can use a small adapter in the shared driver once the common contract is insufficient.

Check the browser's visible sign-in controls and writable composer before sending. The driver uses that visible state without reading account credentials. A visible composer might still be a guest experience on a new site. Verify the site's signed-in state explicitly before marking the provider live-tested.

For a provider smoke test, start with one harmless text-only question whose expected answer is distinctive. Check confirmed completion on a longer streaming question. Run `node --test scripts/council.test.mjs` for stale-reply, timeout, partial-result, and consent regressions. Record which site, UI locale and Kaze runtime were actually tested. Run live probes during acceptance or diagnosis.

Start a fresh Kaze JavaScript session after editing `scripts/*.mjs`. Node caches imported code, including dependencies, for the life of the current REPL. Settings under `providers/` are read from disk on each request.
