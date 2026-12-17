## Model routing for delegated agents

<!-- model-routing-version: {{contentVersion}} -->

When spawning a sub-agent, pick its tier deliberately. Leaving every delegation
on the session's default model means paying deep-tier prices for lookups, or
getting fast-tier answers to questions that need judgment.

A tier is a claim about the work, not about a vendor's lineup:

{{tierMeanings}}

{{modelRoutingTable}}

Shortcut: sub-agent output is yes/no or a list → fast. Output is code or
synthesis → balanced. Output is "which approach is better" → deep.

**On {{hostName}}:** {{howToApply}}
{{labelRule}}{{advisorRule}}{{agentDefinitionRule}}
### When NOT to delegate

Delegation is not free — it pays a full context bootstrap before the sub-agent
reads its first line. Reading 1–3 files to decide or verify something is
cheaper inline. Delegate when the work is 4+ files of exploration, or any
read-then-write pair where the reading would otherwise land in your context and
stay there.

A sub-agent is offered, never required. Sending fact-finding to one that the
parent then repeats anyway pays for the same lookups twice.

Never delegate waiting. A sub-agent spawned to poll a running job, watch its
output or wait for a review pays a full context bootstrap to sit idle: wait on
the job yourself.

### Split by context, never by role

Give a sub-agent a slice of work whose context it can own: an independent
research path, a component behind a clean interface, or a black-box check that
only needs the criteria and the commands. Do not run one piece of work through a
planner → implementer → tester → reviewer pipeline: every handoff loses context,
and such pipelines spend more tokens coordinating than working. The agent that
writes a feature also writes its tests, because it already holds the context.
The one exception is a single check of the finished work (see below), which
needs only the criteria.
Expect a multi-agent run to cost 3–10× the tokens of one agent doing the same
work, so split only when context pollution, real parallelism or conflicting
tools pay for it
(https://claude.com/blog/building-multi-agent-systems-when-and-how-to-use-them).

### Close every delegation with the report contract

A sub-agent's hand-back stays in your context until it compacts, so ask for a
short one and keep the detail on disk. End the delegation prompt with this
block, unless the prompt already sets its own output format (JSON, a schema):

```
{{reportContract}}
```

### Escalate, don't start deep

Run the cheapest tier the task table allows. On a failed or empty result,
retry one tier up. The escalation pays because most delegations never need it,
and because the fast tier is far cheaper than the rest — see Relative cost.
A task the table already puts at `deep` goes there first: a wrong answer from a
cheaper tier costs a retry plus the parent's turns spent acting on it.

### Check the finished work, once

Run one check on the finished result against clear completion criteria, send
specific failures back, and cap the retries. Reviewing every intermediate step
or tool call adds cost without catching more
(https://claude.dev/blog/unhobbling-agent-harnesses).

When that final check is a review, give it a different reader than the one that
wrote the work: the same model shares its blind spots. This is why adversarial
review sits at `deep` even when the code under review was written at
`balanced`.

### Effort is a second axis

Where the host exposes a reasoning-effort setting, raise it before raising the
tier: balanced at high effort often beats deep at low effort, and costs less.
Current models at low or medium effort often match the previous generation at
high, so start low for routine work and raise it only when the result falls
short. Tier and effort are independent knobs, and only one of them is usually
the answer.

### Run independent delegations in parallel

Delegations that do not depend on each other go out in one message. This is
orthogonal to tier and multiplies the saving — three fast lookups in parallel
cost the same tokens as three in sequence, and a third of the wall-clock.

### Relative cost

Per token, at list price, the gaps are uneven. On the Claude lineup, fast to
balanced (Haiku 5.5 to Sonnet 5.5) is about 20×, balanced to deep (Sonnet 5.5
to Opus 5.5) is 2×, and Fable 5.2 is 2× Opus. So moving a lookup down to fast
saves far more than moving a judgment call down from deep, and a failed fast
attempt retried one tier up still costs a fraction of starting at balanced.
Between balanced and deep the price rarely settles the choice: what does is the
tokens spent. A deeper tier at high effort thinks longer, and a cheap tier that
gets it wrong costs a retry and the parent's turns acting on it. Judge by the
cost of the finished task, not of one call.
(https://platform.claude.com/docs/en/models/overview.md)

### project-brain's own routing

`search_context` and explore-class questions return large results; run them
inside a sub-agent so your own context keeps the conclusion and not the
transcript. Structural lookups — `find_symbol`, `find_callers`, `find_callees`,
`impact` — return a handful of lines and belong inline.

The tiers above already include the user's overrides, so there is nothing to read
at delegation time. To change them, create `{{configPath}}` (it does not exist
until someone writes it): `models` remaps tiers per host, `rules` adds or
retiers a task. `project-brain setup` applies it.
