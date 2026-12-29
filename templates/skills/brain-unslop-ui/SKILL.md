---
name: brain-unslop-ui
description: "Trigger: create, build, edit or restyle any UI, page, screen, component, landing, crear interfaz, unslop, se ve hecho con IA, generic UI. Keeps an interface from looking AI-generated, while building it and when cleaning it up."
license: Apache-2.0
metadata:
  author: jcsoftdev
  version: "1.0"
  generator: project-brain
---

<!--
  `generator: project-brain` is an ownership marker, not decoration.
  `project-brain setup` overwrites this directory only when it finds that line;
  without it, setup treats the directory as hand-written and leaves it alone.
  Strip it and you pin this copy forever — no upgrade will ever reach it.
-->

## Activation Contract

Apply to every interface you create or change: page, component, stylesheet, native screen, email, HTML artifact. Not for scored audits (`brain-visual-qa`) or task flows (`brain-ux-redesign`). If a design skill such as `impeccable` sets the direction, this one checks the result.

## Hard Rules

- What the user chose wins: a color, font, layout, wording, `DESIGN.md`, brand tokens. Keep it and mention the conflict.
- Never remove information, a control or an accessible name to look cleaner. Propose it.
- Anchor before building. Bans alone only move you to the next default.
- Invent nothing: no numbers, quotes, customers, logos or live status without a source. Label sample data as sample.
- Nothing from the prompt reaches the screen: no brief wording, design rationale or notes about how it was built.
- Every element answers "what would the user lose without it?" No answer, no element.

## Decision Gates

| Situation | Anchor and pass |
|---|---|
| Project has UI | Its tokens, its components and two neighbouring screens. Reuse before writing |
| New product, no system | One real thing from the subject's world, named in a sentence, plus three real apps that do this job |
| Small edit | Match the neighbours; check only what you touched |
| "Unslop this" on existing UI | Skip the anchor; run the whole catalog, deletions first |
| Native screen | Platform components, type and gestures first |

## Execution Steps

1. State the anchor, the one main action and what the eye should reach first.
2. Build with real or labelled sample content, in all states: empty, loading, error, one item, many, very long text.
3. Default test: could this screen belong to a competitor by swapping the logo? Could its look be guessed from the category? If so, change the structure, not the accent color.
4. Render it at phone and desktop width, in every theme it supports. Run `references/measure.md`; fix numbers that should match and do not.
5. Read `references/catalog.md` and go through it as a separate pass, after building. Delete first, align last.
6. Second pass that only deletes. Then check the same widths and states again.

Always out, unless the user asked: gradient text or glow, colored side stripes, a label above the heading, emoji or sparkles as icons, cards inside cards, rows of identical icon cards, fake stats, fade-in on scroll, more than one filled button per view, controls that do nothing.

## Output Contract

Say what changed per screen, what you left alone and why, and what you could not render or check. If nothing was rendered, say so.

## References

From this skill's directory (`~/.claude/skills/brain-unslop-ui/` in Claude Code):

- `references/catalog.md` — 80 checks: the tell, the fix, when to keep it.
- `references/measure.md` — page probe and source searches.
