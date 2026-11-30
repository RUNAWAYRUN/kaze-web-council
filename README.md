# Kaze Web Council

Ask Gemini, Muse, and ChatGPT through the Kaze-connected browser, then compare the answers in a Codex Skill. The driver uses the browser's default signed-in account at each site.

## Install

Use Codex with access to Kaze's `js` tool and a connected browser. The Kaze JavaScript runtime must be able to read the local Skill files. From the directory containing this README, copy the Skill into a new installation directory.

```sh
kaze_skill_dir="${kaze_skill_dir:-$HOME/.codex/skills/kaze-web-council}"
test ! -e "$kaze_skill_dir" &&
  mkdir -p "$kaze_skill_dir" &&
  cp -R LICENSE SKILL.md providers references scripts "$kaze_skill_dir/"
```

Open a new Codex session and use `$kaze-web-council`. Sign in manually in the connected browser. The Skill follows the browser's default account on every run, including after you change it.

## Run a review

Try “Use `$kaze-web-council` to compare the risks of these two options.” Unspecified reviews use Gemini and Muse. Gemini defaults to Daily Help (`4 Hydrogen`) with low thinking for quicker replies. Muse creates a separate side chat for each request. You can also request ChatGPT, name just one site, or ask for deeper analysis.

Connect a browser dedicated to the Skill. A request replaces any draft in the site composer with the current question. Codex chooses a thinking preset for the question and reports the settings each site's UI exposes. A provider that times out or fails appears with its reason, and the other answers remain available. If submission is uncertain, open the site's conversation and check it before asking again.

Use providers only when your account terms permit browser automation. OpenAI's consumer terms prohibit programmatic extraction of output. Google prohibits automated access that conflicts with its machine-readable instructions, and Gemini's `robots.txt` excludes `/app/` and `/chat/`. See [OpenAI Terms of Use](https://openai.com/policies/terms-of-use/), [Google Terms of Service](https://policies.google.com/terms?hl=en), and [Gemini robots.txt](https://gemini.google.com/robots.txt).

Providers may restrict or suspend accounts for automation that violates their terms. Changes to a provider's website or access controls can interrupt the Skill until its adapter is updated.

The calling agent compares common ground, disagreements, and useful points unique to one answer, then explains the implications for the user. This borrows the side-by-side source view of [Panelize](https://github.com/Manho/Panelize) and the final synthesis of [LLM Council](https://github.com/karpathy/llm-council). Each selected website receives the original question once.

## Run a repeatable job

When the same request can arrive twice, or two callers can share one browser (for example a seat that forwards messages), call `runJob` from `scripts/job.mjs` instead of `askCouncil` directly. It keys the run by a stable id — normally the message id — and stores the result under `~/.cache/kaze-web-council/jobs/` (`KAZE_COUNCIL_STATE_DIR` overrides the root).

```js
let { runJob } = await import('/absolute/path/to/kaze-web-council/scripts/job.mjs');
let jobResult = await runJob(browser, {
  id: 'meeting-2026-11-30',
  prompt: 'Should agents get write access?',
  providers: ['gemini', 'muse'],
  depth: 'quick',
  allowMuse: true,
  timeoutMs: 60_000,
  waitMs: 180_000,
});
jobResult;
```

Use one id per question. A repeated id with the same parameters returns the stored result instead of running again; the same id with different parameters is reported as a conflict and is not run. Different ids are serialized by a machine-wide lock, so both callers can share one browser. A job that started but never finished is reported as `unknown` and is never retried automatically: its submission state is unknowable, and a resend could post the question twice. A record that cannot be read is treated the same way, never as a fresh job. Test it with `node --test scripts/*.test.mjs`.

## Maintain providers

The shared Kaze driver loads one configuration file per site. Run `node --test scripts/*.test.mjs` with Node.js 22 or 24. These tests use browser doubles and require no signed-in account or real messages. GitHub Actions runs the same suite on pull requests. See [provider maintenance](references/providers.md) for the configuration fields and [contributing](CONTRIBUTING.md) for review and release practices.

## Run a Raft relay

The relay forwards an explicit request to Gemini and Muse in the local Kaze browser and posts each site's result in the same Raft conversation. Install Node.js 22 or later and the standalone Raft CLI on the computer running your signed-in Kaze browser.

1. In Raft, create an external agent and add it to the channels where it should accept reviews. Use **Members → Connect an external agent** and follow the device authorization flow for a dedicated CLI profile. Record the agent's UUID from the setup page. See the [Raft external agent guide](https://docs.raft.build/features/agents/external/).
2. Clone this repository and set the following values in the terminal that will run the relay. Keep your credential in the Raft profile managed by the CLI.

   ```sh
   export COUNCIL_RAFT_BIN=/absolute/path/to/raft
   export COUNCIL_RAFT_PROFILE=council
   export COUNCIL_AGENT_ID=00000000-0000-0000-0000-000000000000
   export COUNCIL_CHANNELS='#your-channel,#another-channel'
   export COUNCIL_DM_PEERS='@your-handle'   # optional; direct messages to accept
   node scripts/seat.mjs --check
   ```

   The default Kaze launcher is `~/Library/Application Support/Kite/bin/kaze-mcp` on macOS. Set `COUNCIL_KAZE_MCP` to the absolute path of the launcher generated by Kaze if yours differs. `--check` verifies the Raft identity and loads the council module in Kaze without sending a prompt.

   `COUNCIL_DM_PEERS` is optional and stays empty by default: without it a direct message to the agent is ignored and left unread. List the handles whose DMs the relay should accept, separated by commas, and write `@name~human` or `@name~agent` when a person and an agent share a name. DM text is sent to the selected sites exactly like channel text and the reply is posted back in the DM, so only add people who may send that content to those sites.
3. Start one `node scripts/seat.mjs` process per external agent. Use a process supervisor for continuous operation. In an approved Raft Computer job, pass these settings to `raft proc start` and explicitly select the standalone CLI that owns the external agent profile. The startup identity check refuses a managed agent profile.

   If the startup identity check fails on a Raft Computer, run `"$COUNCIL_RAFT_BIN" --profile "$COUNCIL_RAFT_PROFILE" auth whoami` to see the CLI error. `PROFILE_MANAGED_CONTEXT_CONFLICT` indicates that the process inherited the managed runner's environment. Run `--check` and start the relay from a separate terminal outside that runner, or configure the relay's process supervisor to omit `SLOCK_*` and `RAFT_PROFILE` from the relay's environment. Keep the `COUNCIL_*` settings so the listener can select and verify its dedicated external profile.

4. Start a message in an allowed channel, thread, or direct conversation with the external agent's `@handle`, then write the question. Only the current message body after that handle is sent to the selected sites. Submit questions appropriate for the sites and for the members who can read that conversation.

Stop the relay before upgrading, update the checkout, run `node --test scripts/*.test.mjs` and `node scripts/seat.mjs --check`, then restart it with the same profile and state directory. Local request and reply records default to `~/.local/state/kaze-web-council/<agent-uuid>/`; `COUNCIL_SEAT_STATE_DIR` overrides that location. The shared browser job records default to `~/.cache/kaze-web-council/jobs/`. Both may store private prompt and response text. Keep the state across upgrades to preserve deduplication. If a forced stop leaves `listener.lock`, confirm the old process has exited before removing the empty lock directory. After a delivery timeout, check the original thread and browser conversation before submitting again. An inbox page becomes read when the Raft CLI returns it, so a process crash before local journaling can require manually recovering a message from its thread.
