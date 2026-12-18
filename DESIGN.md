# Deck design

The deck is a studio patch panel. One glance should answer two questions: what each project listens to, and whether anything is running right now.

## Structure

- **Now line**: the page heading. It names the running job and its timer, or says nothing is running.
- **Faceplates**: one per project. Inputs (what it listens to) on the left with jacks on their inner edge; handlers on the right with jacks on their inner edge; cables in between. A source that stopped checking in gets one red note in the faceplate header.
- **Handlers** show their name and nothing about where they run (the faceplate already names the project), plus only counts ("3 running · 2 waiting") or their last outcome; job detail lives in the timeline. Hovering or focusing a handler shows one or two plain sentences on what it does and what it changes.
- Generic handler tooltips name triggers from configured rules; a program filename does not establish what the program does.
- **Jobs timeline**: every job in one list. Running jobs first (glowing swatch, live timer), then waiting jobs in queue order (hollow swatch, the reason each waits: settling, same PR already running, no free slot), then the last twelve finished jobs plus every failed or blocked one from the last week. Each row names its handler and PR or issue, and underneath what triggered it ("comment by alice", "new version by bob"), linked to that exact comment, review, or commit.

Never repeat a fact in two places. A problem lives where it applies: on the faceplate a source feeds, on the handler that is broken, or in Recent for a run.

## Rules

- A cable's colour belongs to its handler, so every input plugged into the same handler shares a colour. Colours are muted until a job runs; a running cable gets a travelling light and the handler LED breathes in the cable colour.
- Red is reserved for things that need a look. Amber means stale or blocked-but-expected. Green means healthy.
- Hovering or focusing an input lights its cables and handlers and dims the rest.
- Under 760px wide the cables disappear and each input shows coloured plugs matching its handlers.
- Light aluminium by default, anodised black under `prefers-color-scheme: dark`. System font; tabular figures for timers.
- Motion only on live work. `prefers-reduced-motion` freezes the pulse and LEDs.
- Text is plain words: "AI pull request review", "Between jobs. 11 waiting to start." No codes except inside a failure detail.
