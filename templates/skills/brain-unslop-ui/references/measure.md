# Measure

Numbers first, then the screenshot. Every result is a lead: look at the element before changing it.

## Page probe

Pass the function to the browser tool's evaluate call, once per width and theme.

```js
() => {
  const all = [...document.querySelectorAll("body *")].slice(0, 1500);
  const items = all
    .map((e) => ({ e, r: e.getBoundingClientRect(), s: getComputedStyle(e) }))
    .filter(({ r, s }) => r.width > 0 && r.height > 0 && s.visibility !== "hidden");
  const own = (e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
  const name = (e) => `${e.tagName.toLowerCase()}${e.id ? "#" + e.id : ""} "${(e.textContent || "").trim().slice(0, 24)}"`;
  const count = (xs) => Object.entries(xs.reduce((m, x) => ((m[x] = (m[x] || 0) + 1), m), {})).sort((a, b) => b[1] - a[1]);
  const pick = (test) => items.filter(test).slice(0, 15).map(({ e }) => name(e));
  const opaque = (c) => !/^(transparent|rgba\(.*, 0\))$/.test(c);
  const px = (v) => parseFloat(v) || 0;

  const nearMisses = [];
  const unevenGaps = [];
  for (const parent of new Set(items.map(({ e }) => e.parentElement))) {
    const kids = items.filter(({ e, s }) => e.parentElement === parent && s.position !== "absolute" && s.position !== "fixed" && s.display !== "inline");
    if (kids.length < 2) continue;
    for (const side of ["left", "right"]) {
      const edges = [...new Set(kids.map(({ r }) => Math.round(r[side] * 10) / 10))].sort((a, b) => a - b);
      edges.slice(1).forEach((x, i) => {
        const off = x - edges[i];
        if (off >= 1 && off <= 8) nearMisses.push(`${side} ${edges[i]} / ${x} in ${name(parent)}`);
      });
    }
    const gaps = kids.slice(1).map(({ r }, i) => Math.round(r.top - kids[i].r.bottom)).filter((g) => g >= 0);
    if (gaps.length > 1 && new Set(gaps).size > 1) unevenGaps.push(`${gaps.slice(0, 12).join(", ")} in ${name(parent)}`);
  }

  const corners = items.flatMap(({ e, r, s }) => {
    const p = e.parentElement;
    const outer = px(getComputedStyle(p).borderTopLeftRadius);
    const inner = px(s.borderTopLeftRadius);
    const box = p.getBoundingClientRect();
    const gap = Math.min(r.left - box.left, r.top - box.top);
    if (!outer || !inner || gap < 0 || gap >= outer || inner >= r.height / 2) return [];
    return Math.abs(inner - (outer - gap)) > 1 ? [`${name(e)}: ${inner}px, expected ${Math.round(outer - gap)}px`] : [];
  });

  return {
    nearMisses: nearMisses.slice(0, 20),
    unevenGaps: unevenGaps.slice(0, 20),
    corners: corners.slice(0, 15),
    fontSizes: count(items.filter(({ e }) => own(e)).map(({ s }) => s.fontSize)),
    fonts: count(items.filter(({ e }) => own(e)).map(({ s }) => s.fontFamily.split(",")[0])),
    filledButtons: pick(({ e, s }) => e.matches("button,a,[role=button],input[type=submit]") && opaque(s.backgroundColor)),
    trackedCapitals: pick(({ e, s }) => own(e) && s.textTransform === "uppercase" && px(s.letterSpacing) > 0),
    gradientText: pick(({ s }) => s.webkitBackgroundClip === "text"),
    sideStripes: pick(({ s }) => ["Left", "Right"].some((d) => px(s[`border${d}Width`]) >= 2 && px(s.borderTopWidth) < px(s[`border${d}Width`]))),
    deadLinks: pick(({ e }) => e.matches('a:not([href]),a[href=""],a[href="#"]')),
    unnamedButtons: pick(({ e }) => e.matches("button,a,[role=button]") && !(e.textContent.trim() || e.getAttribute("aria-label") || e.getAttribute("aria-labelledby") || e.title || e.querySelector("img[alt]:not([alt='']),svg title"))),
    pointerWithoutRole: pick(({ e, s }) => s.cursor === "pointer" && getComputedStyle(e.parentElement).cursor !== "pointer" && !e.matches("a,button,input,select,textarea,label,summary,[role]")),
    sidewaysScroll: document.documentElement.scrollWidth > innerWidth,
  };
}
```

| Field | Read it as |
|---|---|
| `nearMisses` | Sibling edges 1 to 8px apart. Should be 0 or a real indent (34) |
| `unevenGaps` | Vertical gaps inside one parent. Same relation, same number (36, 42) |
| `corners` | Inner radius that is not outer minus gap (39) |
| `fontSizes`, `fonts` | More than four sizes or two families needs a reason (27, 13) |
| `filledButtons` | More than one per view (25) |
| `trackedCapitals`, `gradientText`, `sideStripes` | 17, 2, 1 |
| `deadLinks`, `unnamedButtons`, `pointerWithoutRole` | 69, 77 |

Compare `fontSizes` and content width between screens: some faults only show there (35, 37).

## Source searches

Run from the UI folder. A hit is a place to look, not a fault.

```sh
rg -n 'border-l-|border-left:|border-inline-start:'
rg -n 'bg-gradient|linear-gradient|background-clip: ?text|bg-clip-text|blur-3xl|backdrop-blur'
rg -n 'uppercase|tracking-wide|letter-spacing'
rg -n '✨|🚀|⚡|→|✓|•| · '
rg -in 'oops|something went wrong|successfully|good morning|welcome back|seamless|effortless|supercharge|elevate'
rg -n '>(Submit|OK|Confirm)<'
rg -in 'acme|john doe|jane doe|lorem ipsum|99\.99'
rg -n 'whileInView|IntersectionObserver|data-aos|fade-in|animate-(pulse|bounce)|transition-all|transition: ?all'
rg -n 'href="#"|onClick=\{\(\) => \{\}\}|outline: ?none|outline-none|100vh|h-screen'
rg -n '\[[0-9.]+px\]|#[0-9a-fA-F]{6}\b'
```

The last one finds values outside the tokens; ignore the file that defines them.
