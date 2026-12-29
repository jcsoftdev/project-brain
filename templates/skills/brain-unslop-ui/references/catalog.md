# Catalog: 80 tells of an AI-made interface

Each row: the tell, what to do, when to keep it ("-" means no exception). A row is a question, not a verdict: one tell proves nothing, five on one screen do. Rows 1-50 are adapted from unslop-ui; 51-80 are additions. Credits at the end.

## 1. Decoration

| # | Tell | Do | Keep when |
|---|---|---|---|
| 1 | Colored stripe on the side of a card, row or callout | Separate with space or a quiet fill | The color is a key the user reads |
| 2 | Gradient, glow or colored shadow on cards, text, buttons | One flat color | A mask that hints at more to scroll |
| 3 | Emoji used as icons | One line-icon set, one size and stroke | A person typed it |
| 4 | Sparkle or wand on model features | Name the action | - |
| 5 | Pulsing "live" dot | Remove, or bind it to state that updates | Something is happening right now |
| 6 | Icon, tag or subtitle colors picked for variety | Neutral; a color has one meaning | The color is the data |
| 7 | Boxes in boxes, a border on every group | Space and a heading; at most one line between groups | Dense tables |
| 8 | Drawn or generated stand-in for a photo | Real photo, or an empty slot that offers to add one | - |
| 9 | Arrow after a button's words | Words only | Chevron on a row that opens; mark for a link that leaves |
| 10 | Grid lines or dots behind a page | Plain ground | A canvas, map or chart needs them |
| 11 | 01, 02, 03 on things without order | Drop them | Real steps |
| 12 | Cream page, serif headings, terracotta accent | Color and type from the subject | It is the brand |
| 13 | Generator's font and icons untouched (Inter, Lucide) | A face that suits the subject; icon weight matching its strokes | Native feel wants the system font |
| 51 | Frosted glass and blur as a default surface | Solid surface | It really floats over moving content |
| 52 | Border plus wide soft shadow, or a hard offset shadow, on every box | One elevation cue, only for what floats | The brand is built on it |
| 53 | Icon inside a tinted circle or rounded square | The icon alone, or none | App launchers, file types |
| 54 | Lift, tilt, scale or cursor glow on things that do not respond to a click | Hover feedback only on what acts | - |
| 55 | Dark theme with one neon accent because the product is "technical" | Pick light or dark from who uses it, where, in what light | The user asked |
| 56 | Monospace for ordinary labels | The text face | Code, IDs, measurements |
| 57 | One word of the headline in italics, another color or a gradient | One voice per heading | - |

## 2. Words

| # | Tell | Do | Keep when |
|---|---|---|---|
| 14 | Helper line that repeats the title or label | Delete | It prevents a mistake people make |
| 15 | Slogan as a heading | Name the thing | A marketing headline, still plain |
| 16 | Hype: supercharge, elevate, seamless, effortless | Say what it does | - |
| 17 | Pill or tracked capitals above a heading | Delete | - |
| 18 | Submit, OK, Confirm | Verb plus object | Cancel, Close |
| 19 | Symbols, dashes and dots as style | Plain punctuation | Ranges, minus signs |
| 20 | Stats nobody measured | Real content or nothing | You can point to the source |
| 21 | Dates, money or units written several ways | One format each, from one formatter | A quotation |
| 22 | "Oops! Something went wrong" | What happened, where, and the way out as the button | Cause unknown: say what is safe |
| 23 | System words: codes, device IDs, "Initiate sync" | The user's words | Expert readers own the term |
| 24 | Greeting and a line about today | Start with the content | - |
| 58 | The prompt on screen: "Clean, modern dashboard", "Mobile-first", "This section shows..." | Delete, or write what the user needs there | - |
| 59 | "Not X, it's Y", triads, strings of two-word sentences | One plain sentence | - |
| 60 | Copy a competitor could paste unchanged | A fact only this product can say | - |
| 61 | Seed data too tidy: Acme, John Doe, $99.99, names of equal length | Real records, or uneven samples labelled as sample | - |
| 62 | Title Case On Every Label | Sentence case, one rule for the whole product | Brand or platform rule |
| 63 | "1 items", mixed languages, hard-coded strings | The project's plural and translation helpers | - |

## 3. Hierarchy and structure

| # | Tell | Do | Keep when |
|---|---|---|---|
| 25 | Several filled buttons in one view | One filled, the rest quiet | - |
| 26 | Status badge on every row | Badge the exceptions | Status is what people scan |
| 27 | A new font size per element | Three or four sizes; weight and color do the rest | Phone inputs stay at 16px or more |
| 28 | Stats, filters, metadata nobody asked for | Delete until the content comes first | The filter is how people find things |
| 29 | Switch, checkbox and menu for the same job | One component per job | The choices differ |
| 30 | Placement no good app uses | Follow what three real apps share | - |
| 31 | Everything the same weight | One anchor from real content | Lists, settings, forms |
| 32 | "Quick actions" box far from its objects | The control on the row it changes | It acts on the page or a selection |
| 33 | List of famous brands, each with Connect | Grid of official logos as buttons, name for screen readers | Logo not widely known |
| 64 | Hero kit: badge, centered headline, subtitle, two buttons, logo strip | Open with the product or its real output | - |
| 65 | Three identical cards of icon, title, sentence; a bento grid with nothing to fill it | A list, a table, or one worked example | Items are truly peers people compare |
| 66 | Every section with the same rhythm, centered | Layout from each section's content; left-align text | - |
| 67 | Dashboard opening with four metric cards, trend arrows and sparklines | The list or decision people came for | Those numbers drive an action |
| 68 | Dialog, tabs or accordion for something that fits inline | Put it inline | Protected focus is needed |
| 69 | Links to `#`, menu items without a page, buttons without a handler | Build it or remove it | - |
| 70 | Destructive action beside the main one, same weight | Quiet, apart, with undo | - |

## 4. Alignment and system

| # | Tell | Do | Keep when |
|---|---|---|---|
| 34 | Edges, field widths or buttons 1 to 8px apart | One left and one right edge per column, measured | - |
| 35 | Content width changes between pages | Same width and margins | - |
| 36 | Gaps that vary without reason | A short scale; same relation, same gap | - |
| 37 | Screens that look like different apps | Same title, rows, buttons and capitals | - |
| 38 | Number columns aligned left | Right, same decimals, `tabular-nums` | The number is a name |
| 39 | Unrelated corners inside a rounded card | Inner radius = outer minus gap | Gap wider than the outer radius |
| 40 | Facts strung with dots, bars or slashes | A column or line each; the compared one at the right edge | Breadcrumbs, dates |
| 41 | Text squeezed by a wide control | Give the text the width | - |
| 42 | One gap everywhere | Small inside a pair, medium between items, large between groups | - |
| 71 | One-off values beside existing tokens: loose hex, `p-[13px]` | The token, or add one | - |
| 72 | A second version of a component the project has | Reuse or extend it | - |
| 73 | Component kit shipped untouched | Set its radius, type, color and density from the anchor | Internal tool, by choice |
| 74 | Browser parts left raw: selection, caret, focus ring, autofill, scrollbar | Theme them; scrollbar thin and never shifting content | Native look is the goal |
| 75 | Dark mode by inverting; gray text on color; pale gray body text | Designed surfaces; tint secondary text; 4.5:1 for text | - |

Usual causes of bad edges: an empty wrapper that still takes a `gap`, a `min-height` for something hidden, paddings of two parents adding up, an optical inset on one item only.

## 5. Behavior

| # | Tell | Do | Keep when |
|---|---|---|---|
| 43 | Only "View" or the picture is clickable | The whole row opens; inner controls still work | - |
| 44 | Clickable rows without a sign | Quiet full-row fill under `@media (hover: hover)` | - |
| 45 | Dialog over dialog, "Are you sure?" | Step in place; undo or hold for risk | - |
| 46 | Layout moves when something arrives | Reserve space if it is sure to come, none if it may not | - |
| 47 | Spinner, then blocks, then content; "Nothing here" before loading ends | One placeholder shaped like the content; empty only after loading | - |
| 48 | "Success!" for what people just saw | Nothing | Result out of sight, undoable or failed |
| 49 | Sections fading in on scroll | Show them | Motion answers an action |
| 50 | Filters and tabs lost on reload | Keep them in the address; Back works; never private text there | Native: remember the last view |
| 76 | Only the happy path exists | Empty, error, one, many, slow, no permission | - |
| 77 | Clickable `div`, focus outline removed, icon button without a name | Real `button` or `a`, visible `:focus-visible`, a label | - |
| 78 | Phone view is the desktop stacked; actions only on hover; `100vh` | Reorder for the phone, visible actions, `dvh`, 44px targets | - |
| 79 | `transition: all`, bounce, motion that ignores `prefers-reduced-motion` | Short, named properties, reduced when asked | - |
| 80 | Theater: fake progress, typed-out text that was ready, "Thinking..." with nothing behind | Real progress or a plain wait | - |

## Second-order defaults

Removing the first defaults lands on the next ones. If the result is one of these and nobody asked for it, the anchor was missing: cream with serif and terracotta; near-black with one acid accent; editorial hairlines with tiny mono labels; hard shadows with black boxes; gray minimalism with no content to look at.

## Credits

Rows 1-50 are adapted from `unslop-ui` by Una Kravets (github.com/una/unslop-ui), based on gokhan's (@gkurttech) video series "How to unslop your UI". The original is distributed under this license:

> MIT License
>
> Copyright (c) 2026 Una Kravets
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
