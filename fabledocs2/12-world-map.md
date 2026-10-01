# 12 — World Map

**Governs:** the map screen: rendering, data, gestures, performance.
**Governed by:** [D1, D13](00-START-HERE.md#4-decision-register), R1 ([03 §7](03-architecture-overview.md)).
**Siblings:** [11-mobile-client.md](11-mobile-client.md) (state layers, clock), [10-realtime-and-notifications.md](10-realtime-and-notifications.md) (freshness), [15-security-and-anticheat.md](15-security-and-anticheat.md) (anti-scraping), [16-testing-strategy.md](16-testing-strategy.md) (harness wiring). Curriculum module M4 ([18-build-order-and-curriculum.md](18-build-order-and-curriculum.md)).

---

## 1. What you will learn

- **Why UI frameworks stop scaling**: reconciliation cost, and how to recognize
  the moment a screen has left "UI" and become "scene."
- **Culling**: the oldest trick in graphics — never spend a cycle on what the
  viewer cannot see.
- **Level of detail (LOD)**: spending your pixel budget where zoom says it
  matters.
- **Viewport-driven data loading**: chunking, watermark caching, LRU eviction,
  and prefetch — the same pattern behind every map product you have used.
- **Memoization at the render layer**: cached text layouts and recorded
  pictures as the difference between 2 ms and 20 ms frames.
- **Performance budgets as spec**: numbers a test can fail, not adjectives.

## 2. Context

The map is the one screen in this app that is a *scene*, not a form. A 500×500
world is 250,000 tiles; a populated region shows a couple of thousand villages
at once; the player pans and zooms it like a native map and expects 60 fps.
Every other screen in [11-mobile-client.md](11-mobile-client.md) is ordinary
React Native; this one is a canvas with a data pipeline behind it, and D13
names it explicitly: *the world map is a single Skia canvas.*

v1 shipped a modest map screen backed by `GET /map` radius queries — fine at
prototype scale, and its endpoint was enumerable by scrapers
(`../fabledocs/anticheat.md` catalogs the map-scraping GAP). The August 2026
fix waves hardened that v1 path in place (coordinate bounds, batched worldgen
probing, respawn retry — §15) without changing its shape. v2 rebuilds the
screen on three legs: one canvas, chunked viewport data, and hard frame
budgets. The client renders only public map facts; everything scoped or
sensitive stays behind the read path (R1 and constraint 1 apply to maps too).

## 3. Why the map is not a React tree

The obvious implementation — one `<View>` (or SVG node) per village positioned
absolutely, transformed by pan/zoom state — dies at three separate scaling
walls, and a junior engineer should be able to name all three:

1. **Reconciliation.** React's model is: state changes → rebuild the element
   tree → *diff it against the previous tree* → commit mutations to native
   views. That diff walks every element. With 2,000 village nodes, every pan
   frame that updates a transform in React state rebuilds and diffs 2,000
   elements at 60 fps — 120,000 element visits per second before a single
   pixel is drawn. The commit path was built for forms and lists, not scenes.
2. **Native view cost.** Each RN `View` is a real platform view with layout,
   clipping, and memory. Hundreds are fine; thousands stutter on creation,
   eviction, and traversal — before reconciliation is even counted.
3. **Gesture latency.** Driving the transform through React state means every
   frame of a pinch crosses the JS thread. One dropped JS frame (a GC pause, a
   query refetch) becomes a visible hitch under the user's finger.

The fix inverts ownership: React mounts the map screen **once**; after that,
gestures, camera, and drawing live on the UI thread. During a 10-second pan,
React commits **zero** times — that sentence is a test (§9).

## 4. The rendering model

### 4.1 One canvas

- The map screen renders a single full-screen `@shopify/react-native-skia`
  canvas. All world content — tiles, villages, banners, names, overlays — is
  drawn imperatively into it. There are no per-village components.
- The only React elements on the screen are chrome: the selection card, the
  coordinate-jump input, buttons. Chrome is ordinary RN; the scene is Skia.

### 4.2 The camera

- The **world-space → screen-space transform** is owned by a Reanimated shared
  value: `camera = { cx, cy, scale }` (world coordinates of the screen center;
  `scale` in physical px per tile). It is updated by gesture worklets **on the
  UI thread** and read by the draw pass — React state never carries it.
- The transform is one multiply-add each way:

```
screen = (world − camera.c) × scale + screenCenter
world  = (screen − screenCenter) / scale + camera.c
```

- `worldToScreen` / `screenToWorld` are pure functions in
  `packages/client-core`, property-tested for round-trip identity
  (`screenToWorld(worldToScreen(p)) === p` within float tolerance).

### 4.3 Gestures

Composed via `react-native-gesture-handler`, all handlers as UI-thread
worklets:

| Gesture | Behavior |
|---|---|
| Pan | drags `camera.c`; on release, momentum via decay, clamped to world bounds ±8 tiles of margin |
| Pinch | scales about the focal point (the world point under the fingers stays under the fingers); `scale` clamped to `[SCALE_MIN, SCALE_MAX]` |
| Double-tap | steps zoom to the next LOD tier boundary (§6), animated ≤ 250 ms |
| Two-finger tap | steps zoom out one tier |

`SCALE_MIN` is chosen so the visible region never exceeds ~160×100 tiles —
that caps worst-case visible villages (~2,500 at typical density) and is the
anti-scraping floor: the client cannot *render* the whole world at once, so it
never needs to *fetch* it at once. `SCALE_MAX` shows ~7 tiles across. Honor
reduced-motion: momentum decay is disabled, zoom steps become instant.

### 4.4 The draw pass

Per frame, in order: derive the visible tile AABB from the camera → resolve
visible chunks (§5) → draw base terrain grid → draw villages at the active LOD
tier (§6) → draw overlays (§7) → draw selection halo. Static chunk content is
pre-recorded into Skia pictures (§6.3) so the steady-state frame is mostly
"stamp cached pictures, then draw a handful of overlays."

## 5. The data model: viewport-driven chunks

### 5.1 Chunking

- The world is divided into **32×32-tile chunks**; chunk id
  `(cx, cy) = (⌊x/32⌋, ⌊y/32⌋)`. A 500×500 world is a 16×16 chunk grid (256
  chunks). Chunks are the unit of fetching, caching, watermarking, and picture
  recording.
- Fetch: `GET /map/chunks?q=cx.cy.wm,cx.cy.wm,…` — batched ids, each with the
  client's known per-chunk watermark (or none). Response per chunk: either
  `{ cx, cy, wm, unchanged: true }` (the 304 of this protocol) or the full
  payload.

### 5.2 Chunk payload

```ts
{
  cx, cy, wm,
  villages: [{
    id, x, y,
    ownerId?, ownerName?,          // absent for barbarian villages
    allianceId?, allianceTag?,
    pointsTier,                    // 1–5 bucket, never exact points
    flags                          // own | barbarian | protected
  }]
}
```

- **Never troop data. Never resources. Never loyalty.** A map payload with any
  of these is an intel leak — scouting is the paid-for mechanic that reveals
  them ([02-product-spec.md](02-product-spec.md)), and anything in a map chunk
  is effectively public to scrapers. `pointsTier` is bucketed for the same
  reason: exact points on the map endpoint rebuilt v1's free scraping dataset;
  tiers keep the map readable while pushing precision behind rankings, which
  are rate-limited and paginated. Server-side request budgets and coverage
  caps are specified in [15-security-and-anticheat.md](15-security-and-anticheat.md);
  this doc's obligation is that the *client never needs* more than the budget
  allows.

### 5.3 Cache and freshness

- Chunks live in the query cache under `["mapChunk", cx, cy]`
  ([11 §4](11-mobile-client.md)) with `staleTime` 60 s, fronted by an **LRU**
  policy capped at **128 chunks**: least-recently-*visible* entries are evicted
  beyond the cap. (Payloads are small — ~150 villages × ~64 B ≈ 10 KB — the cap
  exists to bound the recorded-picture cache keyed off them, §6.3.)
- Visible chunks older than 60 s refetch with their watermark; `unchanged`
  answers cost near-zero bandwidth and no re-record. There is no per-chunk
  socket invalidation — 256 chunks × every mutation would be exactly the
  chatty design [10 §4](10-realtime-and-notifications.md) forbids; the map
  tolerates 60 s of staleness by design, and events about *your* villages
  arrive on player rooms regardless.
- **Prefetch ring:** when the camera settles (pan velocity < 50 px/s), fetch
  the missing chunks in a 1-chunk ring around the visible AABB at low
  priority. Prefetch MUST NOT run during an active gesture — bandwidth and JS
  time belong to the frame while the finger is down.

## 6. Culling and level of detail

### 6.1 Culling

Only entities intersecting the visible AABB (+1 tile margin) are drawn.
**Culling** is the through-line concept: the world is 250k tiles, the frame
budget covers ~15k visible ones, and the difference is a rectangle test. The
cull happens at chunk granularity first (chunks outside the AABB contribute
nothing, including their pictures), then per-village inside boundary chunks.

### 6.2 LOD tiers

| Tier | Scale (px/tile) | What is drawn |
|---|---|---|
| **Far** | 3–15 | one dot per village, colored by alliance (own = accent, barbarian = neutral); no text |
| **Mid** | 15–48 | village icon sized by `pointsTier` + alliance banner color; no text |
| **Near** | 48+ | icon + name + `pointsTier` pips + decoration (walls ring at high tier, terrain detail) |

- Tier switches happen at fixed scale thresholds with a small hysteresis band
  (±10%) so a pinch hovering at a boundary does not flicker tiers.
- **Text layout is cached** (memoization): a Skia paragraph is laid out once
  per `(name, tier)` and reused across frames and re-records; layout is the
  expensive half of text, and names do not change frame to frame. Cache capped
  at 512 entries, LRU.

### 6.3 Recorded pictures

Per `(chunk, tier)`, the static content — dots/icons/banners/names — is
recorded once into an `SkPicture` and replayed each frame under the camera
transform. Re-record only when the chunk's `wm` changes or the tier changes.
Picture cache capped at 48 entries (visible set + ring), LRU. This is the
single biggest lever on frame time: steady-state panning replays pictures
instead of issuing thousands of draw calls.

### 6.4 Frame budget

Script time (JS + worklets, per frame, during pan/zoom): **≤ 2 ms**. Total
frame ≤ 16.7 ms with GPU raster inside it. Chunk decode, picture recording,
and text layout are *off-frame* work: scheduled between gestures, never inside
the draw pass.

## 7. Overlays

Overlays are dynamic, few in number (tens, not thousands), and drawn per frame
after the base layers — no picture caching needed.

| Overlay | Source | Rendering |
|---|---|---|
| Incoming-attack markers | `["commands"]` / `["warRoom", id]` ([11 §4](11-mobile-client.md)) | pulsing ring on each own/alliance-shared village with inbound hostiles; pulse driven by a UI-thread clock, honors reduced-motion |
| Op targets | ops planner, [13-alliances-and-social.md](13-alliances-and-social.md) | numbered target pins in alliance color |
| Night-bonus shading | world config window + `serverNow()` ([11 §6](11-mobile-client.md)) — **never device local time** | full-viewport tint + moon glyph while the defender bonus window is active |
| Own-village highlight | `["villages"]` | persistent accent ring at all tiers |
| Selection halo | local UI state | animated ring on the selected village |
| Bookmark pins | Zustand (client-local, [11 §4](11-mobile-client.md)) | pin glyph at mid/near tiers |

Overlay data flows through ordinary queries; the map draws whatever the cache
holds and never fetches on its own outside §5.

## 8. Interaction

- **Tap → select.** Hit-test: convert the tap to world space, gather villages
  from the tapped tile's chunk and its 8 neighbors, pick the nearest within a
  24 px screen radius (finger-sized, zoom-independent). Selection opens the
  village card (bottom sheet): name, owner, alliance, points tier, distance
  from the active village, per-unit travel-time **estimates** (rules preview,
  labeled per [11 §10](11-mobile-client.md)), and actions — Attack, Support,
  Scout, Trade, Profile, Bookmark. Hit-test cost ≤ 1 ms.
- **Long-press → context menu**, including **"send troops here"**: navigates
  to the rally form ([11 §3](11-mobile-client.md)) with target coordinates
  prefilled — the scheduled-send slot picker (D8) included. Also: bookmark,
  copy coordinates.
- **Coordinate jump.** An input accepting the genre's `x|y` form centers the
  camera there (animated ≤ 400 ms). Recent jumps are kept in local history.
- **Bookmarks.** Client-local pins (Zustand-persisted) with a jump list in the
  map chrome. MAY sync to the server profile later; not in scope now.
- Tap targets and the selection card meet the accessibility baseline of
  [11 §14](11-mobile-client.md); the canvas exposes selected-village info via
  an accessibility element mirroring the card.

## 9. Performance budgets and the soak harness

Budgets are spec. Reference device class: mid-tier ≈ Pixel 6a / iPhone 12.

| Metric | Budget |
|---|---|
| Sustained pan/zoom over a region with 2,000 visible villages | 60 fps; p95 frame ≤ 16.7 ms; dropped frames < 1% |
| Per-frame script time during gesture | ≤ 2 ms (§6.4) |
| React commits during a 10 s pan | 0 |
| Hit-test | ≤ 1 ms |
| Map open → first draw (warm cache) | ≤ 500 ms |
| Map open → first draw (cold, incl. chunk fetch) | ≤ 1.2 s |
| Map subsystem memory (chunks + pictures + text cache + textures) | ≤ 120 MB peak |

**The soak harness:** a scripted pan/zoom session — a recorded 60 s camera
path crossing a dense seeded region (pan sweeps, pinch cycles through all
three tiers, coordinate jumps) — driven programmatically, with frame times
captured via a Reanimated frame callback and memory sampled per second. It
runs against a seeded world fixture so density is reproducible. The harness
asserts every row of the table above and fails loudly; CI wiring, device-farm
selection, and flake policy live in
[16-testing-strategy.md](16-testing-strategy.md). Run it locally before every
map PR; the numbers go in the PR description.

## 10. The degradation ladder

Budgets fail in the field on devices the table never met. The map monitors its
own rolling frame time (2 s window) and steps down a ladder rather than
stuttering:

| Rung | Trigger: p95 frame > 20 ms for 2 s while at rung above | Effect |
|---|---|---|
| 0 | — | full rendering |
| 1 | first breach | **drop the decoration tier**: near tier renders mid-style detail plus names only |
| 2 | second breach | **drop banner colors**: mid tier renders far-style dots + icons, uniform banner |
| 3 | third breach | prefetch ring → 0; picture cache halved; text cache halved |

Recovery: one rung up after 10 s with p95 ≤ 12 ms (hysteresis so the ladder
does not oscillate). The current rung is exposed in the debug overlay and
reported as telemetry ([17-observability-and-operations.md](17-observability-and-operations.md))
so "the map is slow on X" arrives with data attached. Ladder position never
changes *what* data is loaded or what is tappable — only how much decoration
is drawn.

## 11. Design notes: rejected alternatives

**MapLibre / a tile server.** The mature answer for *geographic* maps, and
wrong here three ways. It brings an entire stack we do not need — Mercator
projection, vector-tile pipelines, a style DSL, a native map view living
outside our render loop — when our "projection" is one multiply-add on an
integer grid (§4.2). It demands a tile-rendering server deployment, which is a
new ops surface whose only job would be re-encoding data we already serve as
JSON. And live game data (ownership flips, incoming attacks, selection,
op pins) would be fighting a framework built for slowly-changing cartography.
The transferable idea survives, though: §5's chunk protocol *is* vector tiles,
game-flavored — learn the pattern, skip the freight.

**WebView canvas.** A 2D-canvas map inside a WebView means every gesture event
crosses into a second JS runtime with added latency and jitter, no Reanimated
or Gesture Handler integration, a separate memory space, and debugging split
across two worlds. It is how you get a map that feels like a web page embedded
in an app — because it is one.

**Per-village RN Views / react-native-svg.** §3 in full: reconciliation,
native-view cost, gesture latency. SVG additionally rasterizes through a
slower path than Skia for this shape of scene.

**Server-rendered image tiles.** Pre-rendering PNG tiles server-side gives
cheap clients and expensive everything else: a render farm to operate, staleness
measured in minutes (ownership flips redraw tiles), and no per-village
interactivity without a parallel hit-test dataset that reintroduces the JSON
anyway. Rejected while worlds fit in JSON chunks; the door stays open for a
far-zoom *static underlay* if worlds ever grow past chunking.

**Why Skia specifically.** It is the drawing engine RN already ships around
(Flutter-class raster performance), integrates with Reanimated shared values
so the camera never touches the JS thread, and gives recorded pictures (§6.3)
— the memoization primitive this design leans on. v1 had no canvas map to
compare against; this screen is the one place v2 is new construction rather
than a redo.

## 12. Common mistakes

- **Driving the camera through React state** "just for the first version."
  Every subsequent feature builds on the wrong thread; the rewrite never gets
  cheaper than it is on day one (the same lesson as 03's honesty rule).
- **Fetching by radius instead of chunks.** v1's `GET /map?x&y&radius` cannot
  be watermark-cached (every pan is a new query key), overlaps redundantly,
  and enumerates cheaply for scrapers. Chunks are cacheable, dedupable, and
  budgetable.
- **Laying out text per frame.** Name layout at 60 fps is the classic silent
  frame killer; the cache (§6.2) is not optional.
- **Skipping culling because pictures are fast.** Replaying off-screen chunk
  pictures still costs raster time and memory bandwidth; cull first, always.
- **Prefetching during the gesture.** The network callback lands mid-pinch,
  triggers a decode on the JS thread, and the finger feels it. Settle first.
- **Putting "just one more field" in the chunk payload.** Troops, exact
  points, loyalty — each is an intel leak the moment it ships, because chunk
  data is public by definition (§5.2). The review question is not "is it
  useful" but "may every scraper have it."
- **Testing only on sparse dev worlds.** Density is the whole game for this
  screen; the soak fixture (§9) exists so nobody discovers the 2,000-village
  frame time from a player video.

## 13. Exercises

1. Do the arithmetic of §3: 2,000 villages as RN Views panned for one second
   at 60 fps — count element diffs, then estimate commit time at 1 µs per
   element visit. Write the number down; this is why the screen is a canvas.
2. Implement `worldToScreen` / `screenToWorld` in `client-core` with the
   round-trip property test, including pinch-about-focal-point (compose two
   transforms and verify the focal invariant).
3. Build the far tier only: camera, gestures, culling, alliance-colored dots
   from a seeded 2k-village fixture. Measure script time per frame before any
   caching — then add chunk pictures and measure again. Keep both numbers.
4. Break the LRU on purpose: cap the chunk cache at 8 and pan a long path.
   Observe thrash (fetch → evict → refetch) in the network log; restore 128
   and verify the ring stays warm.
5. Record the §9 soak path on a device and wire the frame-time capture.
   Produce the first baseline report for
   [16-testing-strategy.md](16-testing-strategy.md).
6. A teammate proposes adding `wallLevel` to the chunk payload so the near
   tier can draw real wall sprites. Write the one-paragraph rejection citing
   §5.2, then design the alternative (decoration derived from `pointsTier`).

## 14. Definition of done

- [ ] Map screen is a single Skia canvas; React Profiler shows zero commits
      during a 10 s scripted pan.
- [ ] Camera transform lives in a Reanimated shared value; gesture handlers
      are UI-thread worklets; transform functions in `client-core` pass the
      round-trip property test.
- [ ] Chunk endpoint with per-chunk watermarks implemented; `unchanged`
      responses verified in the network log on repeat visits.
- [ ] LRU (128 chunks) + prefetch ring implemented; no prefetch during active
      gestures (asserted by the soak harness).
- [ ] Three LOD tiers with hysteresis; text-layout and picture caches in
      place, capped, LRU.
- [ ] All overlays render from query/Zustand state; night-bonus shading
      computed from `serverNow()`, never device wall time.
- [ ] Tap select, long-press "send troops here" (rally prefill), coordinate
      jump, and bookmarks work end to end.
- [ ] The §9 soak passes every budget row on the reference device class;
      baseline numbers committed to the perf log.
- [ ] Degradation ladder triggers and recovers under an artificially throttled
      device profile; rung telemetry visible in
      [17-observability-and-operations.md](17-observability-and-operations.md)
      dashboards.
- [ ] Chunk payload contains exactly the §5.2 fields — reviewed against the
      intel-leak rule, with the anti-scraping budget cross-checked in
      [15-security-and-anticheat.md](15-security-and-anticheat.md).

## 15. As-built notes (August 2026): the v1 map path and worldgen, post-fix-waves

The v1 codebase this pack rebuilds is still live and received three fix waves in
August 2026. Four of those fixes live on the map/worldgen path, and each carries
a lesson v2 must inherit — the mechanisms below are the current, verified state
of `apps/server`, not aspiration.

**Coordinate bounds match the world, not a guess.** `mapQuerySchema`
(`packages/shared/src/schemas/index.ts`) accepted `x`/`y` up to 10,000 — ten
times beyond the largest legal world (`adminCreateWorldSchema` caps size at
1000). Now `x`/`y` are bounded 0–1000 and `radius` 1–15 (default 8). Harmless-
looking slack in a query schema is free probing surface; the bound should always
be derived from the same constant that bounds the data. (v2's chunk ids inherit
this rule: `cx, cy` validate against the world's actual chunk grid.)

**Tile probing is one range query, not N point queries.** `findFreeTileNear` and
`seedBarbariansAround` (`apps/server/src/services/worldgen.ts`) used to issue a
`findFirst` per candidate tile — hundreds of sequential round trips, and worse,
*inside the battle transaction* whenever a capture rimmed a player (respawn runs
in the resolver). The fix is the `occupiedTiles` helper: load the whole candidate
box (±30 tiles for spawn search, the seeding radius for barbarians) with **one**
range query into a `Set`, then probe in memory. This is §5's chunk thinking
applied server-side: fetch by region, test by lookup.

**Spawn races re-roll; deterministic conflicts map to errors.** Two simultaneous
registrations can race for the same spawn tile; the DB's `@@unique([worldId, x,
y])` makes one of them fail with Prisma `P2002`. The register/join paths
(`apps/server/src/routes/auth.ts`, `routes/community.ts`) inspect `meta.target`:
a tile collision re-rolls with a fresh spawn point; `email`/`name` collisions —
deterministic, retrying is useless — map to `EMAIL_TAKEN`/`NAME_TAKEN`. The
pattern to carry forward: *retry the random, surface the deterministic.*

**Rim respawn is savepoint-isolated and retried.** When a capture takes a
player's last village, the respawn runs inside the battle transaction under a
`SAVEPOINT rim_respawn` with up to 3 attempts (`apps/server/src/workers/
handlers.ts`). Before this wave the respawn ran unguarded inside the battle
transaction: a routine tile race (`P2002` against a concurrent registration)
rolled the **whole battle** back for a retry, and a persistent failure wedged
the capture as `MARCHING` forever, poisoning every reconcile sweep behind it.
The savepoint and the 3 attempts landed together: transient failures now retry
with a fresh tile roll, and a persistent one sacrifices only the respawn, never
the battle. A genuinely full world (`WORLD_FULL`, a clean taxonomy error,
never a 500) still lets the battle commit and logs for an admin. v2's conquest
cascade golden ("Conquest cascade" family, §4.3 of
[16-testing-strategy.md](16-testing-strategy.md)) must cover exactly this: the
respawn failing transiently, retrying, and never wedging the resolution.
