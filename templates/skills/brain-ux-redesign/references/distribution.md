# Distribution

The question behind every check: does each element get space, position and weight in proportion to how often it is used and how much it matters?

## Task tiers

Reuse the task ranking from `protocol.md`. Give every region of the screen the tier of the most important task it serves:

- **Primary**: a priority task depends on it at this step.
- **Secondary**: supports the decision, or a task done every few visits.
- **Occasional**: settings, rare actions, metadata, promotion.

## Space budget

Measure the share of the first viewport each region takes at 375, 768 and 1440, with the probe below.

| Region | Tier | Share now (375 / 768 / 1440) | Share proposed | Why |
|--------|------|------------------------------|----------------|-----|

Read it with these rules. They are heuristics: cite them as such.

- **Inversion**: an occasional region takes more of the first viewport than a primary one. Always a finding.
- **Fold**: the primary task starts in the first viewport at 375 and 1440 without scrolling.
- **Chrome**: navigation, headers, toolbars and banners above roughly a third of the first viewport on an Operate screen are a finding.
- **Prime position**: the first fixation zone (top-left in LTR, top-right in RTL, center on sparse layouts) belongs to a primary region.
- **Breathing space versus dead space**: whitespace that separates groups helps; whitespace that pushes primary content below the fold costs.

## Attention levels

- **L1**: one element per view, the answer to "what is this and what do I do".
- **L2**: three to five elements that support the decision.
- **L3**: everything else, visually quiet.

Blur the screenshot and name the first three things that stand out and what makes them win: size, contrast, color, isolation or motion. They must be L1 and L2. Two competing L1 elements, every heading at the same weight, or badges louder than the data are findings.

## Grouping

Use the weakest separator that works, and escalate only when it fails:

1. proximity;
2. shared alignment edge;
3. divider;
4. background tint;
5. card or raised surface.

Space inside a group must be clearly smaller than space between groups, at least one step of the spacing scale. Equal spacing everywhere erases the groups. A card around every block is a finding unless each card is an independent, movable unit.

## Action placement

- The primary action sits next to the object it acts on, in the same position across screens.
- One primary action per region; secondary actions quieter; occasional actions in an overflow menu.
- Destructive actions stand apart from the primary one, and confirm in proportion to their cost or offer undo.
- Bulk actions appear on selection, not permanently.
- On touch, frequent actions sit in the thumb zone and never depend on hover.

## Disclosure and density

Classify each element as always visible, on demand, contextual, a secondary view, or removed. Never hide what the primary decision needs; never give equal weight to something most visits ignore.

Density follows the audience: comfortable for occasional or new users, compact for expert, high-volume use. When both exist, propose a density setting rather than a compromise.

## Region probe

Pass as the `function` of chrome-devtools `evaluate_script`. Add `[data-region]` attributes in a local build, or pass the selectors you identified from the snapshot.

```js
(selectors = "header,nav,main,aside,footer,[role=banner],[role=navigation],[role=main],[role=complementary],[role=toolbar],[data-region]") => {
  const vw = innerWidth, vh = innerHeight;
  const visible = (r) => Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
  const regions = [...document.querySelectorAll(selectors)].map((e) => {
    const r = e.getBoundingClientRect();
    return {
      region: e.dataset.region || e.getAttribute("aria-label") || e.getAttribute("role") || e.tagName.toLowerCase(),
      firstViewportShare: +(visible(r) / (vw * vh)).toFixed(3),
      startsAbove: r.top < vh,
      top: Math.round(r.top),
    };
  });
  const leftEdges = new Set([...document.querySelectorAll("body *")]
    .map((e) => e.getBoundingClientRect())
    .filter((r) => r.width > 0 && r.height > 0 && r.top < vh)
    .map((r) => Math.round(r.left)));
  return { viewport: [vw, vh], regions, distinctLeftEdges: leftEdges.size, horizontalScroll: document.documentElement.scrollWidth > vw };
}
```

Nested regions overlap; report the leaf regions. Every extra left edge needs a reason. `horizontalScroll` at 320 fails WCAG 1.4.10.

## Spatial thesis handoff

When `impeccable` is installed, each changed screen's spec becomes the spatial thesis `impeccable layout` asks for before editing:

- **Primary path**: the task path the screen serves, in order.
- **Together and apart**: the groups and the boundaries between them.
- **Leads and supports**: L1, L2, L3.
- **Density and rhythm**: the density, and the spacing roles in `DESIGN.md` tokens (inside a group, between groups, between sections).
- **Adaptation**: per breakpoint, what reorders, collapses, moves to overflow or hides.

Give the user the command (`$impeccable layout <target>` with the spec) and let them run it.
