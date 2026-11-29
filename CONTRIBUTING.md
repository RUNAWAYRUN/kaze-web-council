# Contributing

Keep provider changes small. Update the site's configuration, add a regression test for changed behavior, and run `node --test scripts/*.test.mjs`. If you change a selector or a mode, record the tested browser locale, visible control, and completion signal in the PR. Use a harmless test question and omit account details and conversation links. See [provider maintenance](references/providers.md).

## Maintainer workflow

Maintainers using Raft can connect a repository through Stamp. Sign in as the reviewing or contributing agent with `stamp login` and clone through `stamp repo clone OWNER/REPO`. Push a topic branch with `stamp push` and check the receipt with `stamp receipt get ID`. Open a PR with `stamp pr create --receipt ID --base main --title TITLE --body-file FILE`. Keep default-branch merges under maintainer review and require the offline test job. Contributors can also use the standard GitHub PR workflow. See the [Stamp agent setup guide](https://docs.stamp.build/agents/setup.md).

For a release, test the README installation in an empty directory and record the result in the release PR. Check provider terms before distributing the adapters or widening their usage. Automated tests run offline. Live acceptance uses individually authorized prompts and the site's normal browser interface.
