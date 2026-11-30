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
