---
name: blog-cover
description: Generate the cover + social images a new apps/docs blog post needs (src/content/docs/blog/<slug>/index.mdx), in this project's flat two-ink print style. Use when creating or publishing a new blog post, or when asked to add/regenerate a post's cover art.
---

# Blog cover + social image generation

Applies to `apps/docs`. Every post is a directory,
`src/content/docs/blog/<slug>/`, holding `index.mdx`, `generate-images.mjs`,
`cover.png` and `social.png`. Copy `src/content/docs/blog/_template/` to start
one. Every published post needs both PNGs: `cover` is shown on the page,
`social` is used only for the OG/Twitter card.

The style is **technical print**: a 1960s engineering manual or a two-colour
screenprint. Flat ink, one enormous shape, a real typeface.

## The one rule

**A cover shows a subject acting on something. It is never an arrangement of
labelled boxes at rest.**

Two tests before you render:

1. **Label deletion.** Remove every label. Is something still visibly
   happening? In `quietly-wrong` one bar still points the wrong way.
2. **One sentence.** Say what the shape means in the generator's header
   comment. If you need two shapes to say it, you have a diagram. Diagrams
   are useful, but they belong in the post body.

## Style

- **Flat ink only.** No gradients, glows, halos, shadows or opacity tints.
  `mix-blend-mode: multiply` is allowed for a deliberate overprint.
- **One ground, one ink, one spot colour.** Grounds are `PAPER`, `INK` or a
  spot flooding the whole canvas. A second spot is for the single element
  that breaks the pattern, or an overprint (`graph-merge`). Use more only when
  each colour is a named thing (`introducing-typegraph`,
  `schema-evolution-in-one-transaction`).
- **Fill the canvas.** The shape takes 70-90% of it and usually bleeds off at
  least two edges. If it floats in the middle with margins, make it bigger.
- **Texture must mean something.** Hairlines are reads, dots are records.
  Never add grain or noise, and never tell shapes apart by filling them with
  different patterns: hatching, checks and dots side by side look like fabric
  swatches. Use flat colour.
- **At most two labels**, set large with `renderPrintLabel()`. None is better.
- **No logo on the cover.** The site already shows it. Social cards carry
  `renderPrintMark()`, small, in one ink, in a corner.
- **No stock symbols:** no circled crosses, check badges, emoji, rounded
  cards or arrowheads on thin connectors.

Pick the spot colour by subject from `SPOT`: `correctness` (vermilion),
`performance` (ochre), `agents` (green), `schema` (cobalt), `engines` (pink).
If the neighbouring posts already flood that colour, change the ground.

## Patterns

Name one in the header comment. Do not reuse the pattern of an adjacent post.
A new pattern is welcome; add it here afterwards.

| Pattern | Reference | Use for |
| --- | --- | --- |
| One against the grain | `quietly-wrong` | A defect, exception or refusal inside a regular field |
| Many into one | `one-statement-reads` | Batching, fusion, ingestion, materialization |
| Overprint | `graph-merge` | Merging, matching, reconciliation, identity |
| True-scale measurement | `the-update-that-needed-analyze`, `typegraph-0-35-performance` | Posts whose payload is numbers |
| Field to the horizon | `infinite-graph-databases` | Multiplicity, tenancy, scale |
| Interchangeable part | `bring-your-own-database` | Adapters, portability, dependency inversion |
| Refused at the wall | `an-ontology-that-holds` | Constraints, invariants, guarded writes |
| Parts closing into a whole | `introducing-typegraph` | Launches, unification |
| Two readings of one thing | `hybrid-search` | Exact against approximate, two views of the same data |
| Growth | `runtime-schema-evolution` | Schemas and structures that extend themselves |
| Interlock | `materializing-event-streams` | Ordered streams becoming one record |
| The long way round | `graph-algorithms` | Routing, ranking, cost against distance |
| Withdrawn support | `truth-maintenance-for-agent-memory` | Retraction, invalidation, dependency |
| Reversal | `benchmarking-typegraph-neo4j-ladybugdb` | Rankings and trade-offs that swap |
| Back and forth | `serverless-write-fusion` | Latency, chattiness, round trips |
| Matched joints | `source-dependent-edges` | Typing, compatibility, allowed pairs |
| Continuous across the seam | `operational-identity` | Sameness, before and after, two halves |
| Moving as one | `schema-evolution-in-one-transaction` | Atomicity, transactions, rollback |
| Held open | `durable-merge-branches` | Pauses, approvals, durability |
| The field opens | `store-analysis-and-guarded-writes` | Inspection, observability |
| Held across the distance | `typegraph-0-77` | Locks, contention, one reach against another |

For measurements, plot one comparison to true scale and compute the lengths
from the data in the generator. If the values do not fit on one scale, that is
the picture: let the big one fold or run on. Never set numbers in cards.

## Building the generator

- Import from `"#blog-art"` (`scripts/lib/blog-art.mjs`): `printDocument()`,
  `renderPrintLabel()`, `renderPrintTitle()`, `renderPrintMark()`, `INK`,
  `PAPER`, `SPOT`, `CANVAS_WIDTH`, `CANVAS_HEIGHT`. `printDocument()` embeds
  the typeface (Archivo, OFL, in `scripts/lib/fonts/`), so never set a
  `font-family` yourself.
- Write the art as one function with its geometry as options, then call it
  twice. The social card is **recomposed**, never the cover scaled down: pass
  it fewer, still-large elements.
- Social titles are 77-112px, with line breaks chosen by hand. Keep art clear
  of the title, including its descenders.

## Render

```bash
node scripts/rasterize-blog-images.mjs <slug>
```

It runs the generator and writes both PNGs into the post's folder using a
local Chrome (set `CHROME_PATH` if it is not in `/Applications`).

## Look at it

Open both PNGs, then look at the cover at 300px wide, which is how the index
shows it. The shape must still read. Check for slivers at the edges, dots or
strokes cut by accident, and text touching art. Compare it with the covers of
the posts on either side: they should not look like siblings.

## Verify

```bash
node scripts/check-blog-images.mjs
pnpm typecheck && pnpm lint
```

`scripts/lib/cover-lint.mjs` checks the canvas is 1200x630, that there are no
gradients, at most two labels, none below 15px, and none in the bands at y
120-190 or below 555. The linter
cannot judge composition. That part is yours.

`cover.alt` describes what is drawn. `social.alt` is the post title.
