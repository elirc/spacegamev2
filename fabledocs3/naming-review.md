# Naming Review & Space-Theme Brainstorm

**Status: ideas only — no code, config, or copy changes.** This reviews every
player-facing (and some internal) name in the game, critiques it, offers
better in-theme alternatives, and then goes deep on a full space re-theme —
the repo is literally called `spacegamev2`, so someone clearly smelled this
already. Names below are grouped: current → critique → medieval alternatives →
space-theme candidates. A complete "one coherent space skin" table closes the
doc.

A note on method: good strategy-game names are (1) instantly legible at a
glance in a list, (2) distinct from each other by first letter or shape when
skimmed, (3) evocative of *function*, and (4) short enough for a mobile row.
Judge every idea against those four.

---

## 1. The game itself

| | |
|---|---|
| Current | **Warband** (package scope `@warband/*`) |
| Critique | Solid but heavily collided: Mount & Blade "Warband" owns the term in gamers' heads. Also says nothing about persistence, worlds, or scale. |
| Medieval alternatives | *Fiefdom*, *March & Banner*, *Palisade*, *Levy*, *The Marches*, *Warmark* |
| Space candidates | **Starhold** (holds the "hold your territory" idea), *Voidmark*, *Orbital Crowns*, *Expanse Protocol*, *Redshift Empires*, *Kessler* (debris-field vibes; risky/obscure), *Farlight*, *Helios Accord* |

`Starhold` is the strongest single candidate: two syllables, unclaimed-ish,
and it names the core loop (hold your star).

---

## 2. Core geography & entities

### Village
- **Critique**: perfectly clear, perfectly generic. Fine for medieval.
- Medieval upgrades: *Holding*, *Steading*, *Burg*.
- **Space**: **Colony** (obvious, right), *Outpost*, *Habitat*, *Settlement*,
  *Station*. Recommend **Colony** for owned, **Outpost** reserved for small
  NPC ones — gives the space skin a free vocabulary distinction medieval
  doesn't have.

### Barbarian village
- **Critique**: genre-standard but mildly off — "barbarian" implies people
  who attack you; ours never do, they're loot piñatas. Slightly colonial
  ick if examined.
- Medieval upgrades: *Abandoned village*, *Ruins*, *Freeholds*.
- **Space**: **Derelict** (a drifting, claimable station — best flavor fit:
  explains why it doesn't fight back, why you can farm it, and why capturing
  it is just… docking), *Wreck*, *Ghost Station*, *Unclaimed Habitat*,
  *Rogue Colony*.

### World
- **Critique**: fine, but in a space game "world" collides confusingly with
  planets.
- **Space**: **Sector** (recommended — "join Sector 7" sounds great and keeps
  admin speak natural), *Galaxy*, *Cluster*, *System*. Note: *Galaxy* makes
  world-speed naming fun ("a 2× galaxy") but Sector reads better in UI chips.

### Map / tile / coordinates
- **Critique**: neutral. Coordinates as `(x|y)` are genre-canon; keep.
- **Space**: **Starmap**; tiles become **grid sectors** or just *the grid*.
  "Rim" gets fun here — see Rimming below.

### The rim / rimming
- **Critique**: insider jargon inherited from Tribal Wars; new players have
  no idea what "rimmed" means and it has an unfortunate double meaning we
  should not pretend we haven't noticed. Genuinely worth renaming even in
  the medieval skin.
- Medieval upgrades: *Exiled*, *Banished*, *Driven to the borderlands*.
- **Space**: this is where space *wins*. **Cast to the Outer Rim** is
  thematic gold — "the Rim" is already sci-fi canon for the galactic edge.
  *Adrift*, *Jettisoned*, *Deorbited* (dark-funny), **Exiled to the Fringe**.
  Recommend player-facing verb **exiled**, place **the Fringe** or **the
  Outer Rim**, stat `timesExiled`.

---

## 3. Resources

Current: **Wood / Clay / Iron**, produced by **Timber Camp / Clay Pit / Iron
Mine**, stored in a **Warehouse**, population capped by a **Farm**.

- **Critique**: crystal clear, zero flavor risk. The only knock: clay is the
  least evocative resource in the genre ("I died for clay").
- **Space mapping** (the big one — needs to keep three parallel resources
  with identical roles, all one-syllable-ish and visually distinct):

| Slot | Option set A (industrial) | Option set B (elemental) | Option set C (flavor-max) |
|---|---|---|---|
| Wood → | **Alloy** | Titanium | Salvage |
| Clay → | **Silicate** | Carbon | Regolith |
| Iron → | **Plasma** | Helium-3 | Isotopes |

  - Set A is the recommendation: *Alloy* (structures), *Silicate* (chips/
    glass), *Plasma* (energy/weapons) — each hints at what it should gate.
  - Other singles worth keeping in the pool: *Ore*, *Crystal*, *Fuel*,
    *Antimatter* (feels too endgame for a basic resource), *Ice* (real
    space-economy flavor — water is life — but reads "weak" in a war game).
- **Population / Farm** → **Crew**, capped by **Habitat Dome** or **Life
  Support**. "Life Support" is evocative but grim when full ("Life Support
  at capacity" = great flavor, arguably *too* real). *Hydroponics Bay* is
  the classic middle ground. Recommend **Crew** + **Hydroponics**.
- **Warehouse** → **Cargo Bay**, *Storage Depot*, *Silo*, **Vault**.
  Recommend **Cargo Bay** (instantly legible).

---

## 4. Buildings (10)

| Current | Critique | Medieval alt | Space candidates (bold = pick) |
|---|---|---|---|
| Headquarters | Bland but functional | Keep, or *Great Hall* | **Command Center**, Bridge, Nexus |
| Timber Camp | Fine | — | **Alloy Foundry**, Extractor, Scrapworks |
| Clay Pit | Weakest name in the game | *Brickworks* | **Silicate Refinery**, Fabricator |
| Iron Mine | Fine | — | **Plasma Reactor**, Fusion Tap, Collider |
| Farm | Fine | *Granary* (no — that's storage) | **Hydroponics**, Habitat Dome, Biodome |
| Warehouse | Fine | *Storehouse* | **Cargo Bay**, Depot, Vault |
| Barracks | Fine, genre-canon | — | **Shipyard** (armies become fleets — see §5), Hangar, Drydock |
| Wall | Fine | *Palisade*, *Rampart* | **Shield Array**, Defense Grid, Aegis Emitter |
| Market | Fine | *Trade Post* | **Trade Hub**, Exchange, Docking Ring |
| Academy | Good — implies elite training | — | **Diplomatic Institute** (if Nobles→Envoys), Psi Academy, War College |

Naming-system note: space set A gives every economy building a verb-ish
industrial identity (Foundry/Refinery/Reactor) — strong skimmability, three
distinct first letters. Check icon silhouettes do the same work.

---

## 5. Units (6)

The medieval six are genre-canon and legible. The space skin's cleverest move
is reframing **armies as fleets** — travel time across a starmap makes *more*
intuitive sense for ships than for spearmen with sandwiches.

| Current | Role | Critique | Space candidates (bold = pick) |
|---|---|---|---|
| Spear (Spearman) | Cheap anti-cavalry defense | Canon | **Interceptor** (cheap, defensive, anti-fast), Drone, Picket |
| Sword (Swordsman) | Anti-infantry defense | Canon | **Sentinel**, Bulwark, Aegis Frigate |
| Axe (Axeman) | Cheap offense | Canon | **Raider**, Marauder, Strike Craft |
| Scout | Intel, no combat | Canon | **Probe** (perfect — cheap, expendable, information), Recon Drone, Spyglass Array |
| Light Cavalry | Fast raider, big carry | "Light Cav" abbreviates well | **Corsair** (fast, piratical, carries loot), Lancer, Skiff |
| Noble (Nobleman) | Conquest; loyalty hits | Canon but archaic | **Envoy** (see below), Emissary, Herald, Flagship, Sovereign |

The **Noble problem** is the deepest theme question in the re-skin. Loyalty
capture is *political*, not military — a noble persuades a village to defect.
Space options split two ways:

- **Political skin**: Noble → **Envoy** / *Emissary*, Loyalty → **Allegiance**
  or *Morale*, capture = the colony defects. Gold coin → **Charter** (you buy
  colonial charters to commission envoys). Cohesive and keeps the "not a
  combat unit" truth (30 attack, 100 pop).
- **Military skin**: Noble → **Flagship**, Loyalty → **Shield Integrity** or
  *Control*, capture = boarding action. Punchier, but then why does the
  flagship barely fight, and why does "shield integrity" regenerate loyalty-
  style in peacetime? Political skin fits the mechanics better.

Recommendation: **Envoy / Allegiance / Charter** as the coherent trio.

Class split (infantry/cavalry weighting in combat): becomes **capital /
strike** craft, or *heavy/light* hulls. "Scouts count as cavalry" →
"probes count as strike craft" — equally arbitrary, equally fine.

---

## 6. Conquest vocabulary

| Current | Critique | Space candidates |
|---|---|---|
| Gold coin / minting | Clear; "minting" is nice flavor | **Charter** (commissioned), *Command Codes*, *Beacon Keys*, Warrants |
| Loyalty (0–100) | Genre-canon, immediately understood | **Allegiance**, Morale, Control, Sovereignty |
| Capture | Fine | **Annexation**, Defection (political skin), Seizure |
| Rimming | See §2 — rename regardless | **Exile to the Outer Rim / the Fringe** |
| Beginner protection | Descriptive but dry | Medieval: *Truce of the New Lord*. Space: **Quarantine Shield**, *Newcomer Accord*, *Safe Harbor Protocol* — recommend **Safe Harbor** |

---

## 7. Trading

| Current | Critique | Space candidates |
|---|---|---|
| Merchant | Fine | **Freighter** (recommended — logistics-as-ships is intuitive), Hauler, Trade Barge |
| Shipment | Fine | **Convoy**, Freight Run |
| Offer / ask | Financial-neutral, keep | Keep — or *manifest* for flavor overload (don't) |
| Escrow | Internally precise; player-facing copy says "goods are escrowed", a bit legal | **"Cargo held in the Trade Hub"** — same everywhere |
| 3:1 anti-pushing ratio | Internal term "pushing" is genre jargon | Space slang candidate: **"tribute running"** — flavor for the ban reason string someday |
| `PUSHING_CAP` / `BAD_TARGET` (new, Aug 2026) | These error codes are now *player-facing* copy — the anti-pushing cap and self-attack ban ship real error strings | The "tribute running" flavor slot above now has a concrete home: the `PUSHING_CAP` message is the most jargon-exposed string in the game ("daily net-transfer limit") and should be first in line for any re-theme copy pass |

---

## 8. Social layer

| Current | Critique | Space candidates |
|---|---|---|
| Alliance | Canon, keep in any theme | Keep. Flavor alternates: **Coalition**, Syndicate, Compact, Armada, House |
| Tag (2–5 chars) | Canon | Keep — *call sign* as the label is a nice touch |
| Leader / Officer / Member | Utterly clear; a bit dry | Medieval: *Warlord/Marshal/Sworn*. Space: **Commander / Captain / Crew** — but beware "Captain" colliding with player-identity fantasies; *High Command / Officer / Operative* avoids it |
| War room | Great name — keep even in space (war rooms are timeless) | If forced: **Tactical Overlay**, Ops Deck, Battle Board |
| Invite / application | Clear, keep | Keep; *transmission* flavor optional |
| World chat | Fine | **Sector Comms** / *Open Channel* — "Comms" is the recommended chat noun everywhere |
| Alliance chat | Fine | **Coalition Comms** / *Secure Channel* |
| @mention | Standard | Keep |

---

## 9. Events, competition, progression

| Current | Critique | Space candidates |
|---|---|---|
| LOOT_RACE ("Loot Race") | Does what it says | **Salvage Rush**, Plunder Run, Cargo Grab |
| BARB_HUNT ("Barb Hunt") | "Barb" is deep jargon — weakest event name | **Derelict Sweep** (pairs with Derelict), Ghost Hunt, Wreck Clearing |
| POINTS_SPRINT ("Points Sprint") | Clear but names the *metric*, not a fantasy | **Expansion Sprint**, Land Rush → *Star Rush*, Growth Surge |
| Prize pool | Fine | Keep; *bounty* optional |
| Badge | Fine | **Commendation**, Medal, Insignia — recommend **Commendation** (military-space register) |
| Points | Genre-canon score | Keep, or **Influence** if the political skin goes deep |
| Rankings | Fine | **Leaderboard** is honestly better in both themes; *Sector Standings* for flavor |
| Compete (tab) | Verb-as-tab is slightly awkward | **Rivals**, Standings, *Arena* (wrong genre), **Galaxy** (if it merges rankings+events+worlds someday) |

---

## 10. Systems & UI copy

| Current | Critique | Space candidates |
|---|---|---|
| Tutorial checklist | Internal name fine; player-facing header worth flavor | Medieval: *Your first orders*. Space: **First Contact Protocol**, Commissioning Checklist |
| Reports | Fine | **Logs** / *Ship's Log* — recommend keeping **Reports** (comprehension beats flavor for the most-read screen) |
| Incoming banner ("Incoming attack!") | Good urgency | **"Hostiles inbound"** — objectively cooler |
| Countdown timers | — | Keep; space skin can use `T-minus` formatting in flavor spots (not in dense lists) |
| News (admin cards) | Fine | **Dispatches**, Bulletins, *Subspace Bulletin* |
| Profile | Fine | **Service Record** — strong flavor, still legible |
| Push copy ("Event finished!", etc.) | Serviceable | Rewrite alongside whatever theme wins; push copy is the most-seen writing in the game |
| Admin | Internal, keep | Internal, keep (resist "GM/Overseer" — clarity wins for tooling) |
| World speed | Fine | **Sector speed**; a "2× sector" |
| Premium (queue slots) | Unlaunched — name the *program* before launch, not "premium" | Medieval: *Charter* (collides with §6 if space uses it), *Steward*. Space: **Command License**, Fleet Pass, *Prime* (taken, avoid) |

---

## 11. Internal/code naming worth flagging (still no changes — just noting)

- `spacegamev2` (repo) vs `warband` (package scope) vs medieval content — the
  three-way mismatch is the strongest argument that a naming decision is
  overdue; whichever theme wins, align repo, scope, and copy in one pass.
- `VillageUnit`, `BuildQueueItem`, `TrainQueueItem` — clear; rename only as
  part of a real re-theme (churn isn't worth it alone).
- `rimmedCount` — rename with the player-facing term when §2 lands
  (`timesExiled`).
- Event enum values (`LOOT_RACE` etc.) are stored in DB rows — a re-theme
  needs a data migration or a display-name mapping layer. Cheapest path:
  **keep enums, add display names in `EVENT_LABELS`** (that mapping already
  exists — the re-skin can be config-only). *Confirmed against the schema:*
  `Event.type` is a plain `String` column, not a Postgres enum, so new event
  types and display names are additive — no migration needed.
- `SPEC-GAP` / `HOLE` comment taxonomy — excellent, keep forever.

*Staleness check (2026-08-13):* reviewed against the August fix waves.
Everything above still holds — the waves changed behavior, not names. Two
additions worth knowing: the new socket events `alliance:kicked` and
`alliance:role-changed` follow the existing `noun:verb` convention (good,
keep it for future events), and the new SYSTEM report kind
`attack-bounced` joins the kebab-case report-kind family. The proposed
event types in `live-ops-calendar.md` should get their space-skin names
from §9's pattern when/if the re-theme lands.

---

## 12. The coherent space skin (full proposed mapping)

If the space theme wins, this is the internally consistent set — every name
chosen to reinforce the others (industrial economy, political conquest,
naval-military society):

| Domain | Current | Proposed |
|---|---|---|
| Game | Warband | **Starhold** |
| World | World | **Sector** |
| Village | Village | **Colony** |
| Barbarian village | Barbarian village | **Derelict** |
| Resources | Wood / Clay / Iron | **Alloy / Silicate / Plasma** |
| Population | Population (Farm) | **Crew** (Hydroponics) |
| HQ | Headquarters | **Command Center** |
| Producers | Timber Camp / Clay Pit / Iron Mine | **Alloy Foundry / Silicate Refinery / Plasma Reactor** |
| Storage | Warehouse | **Cargo Bay** |
| Military bldg | Barracks | **Shipyard** |
| Defense bldg | Wall | **Shield Array** |
| Trade bldg | Market | **Trade Hub** |
| Conquest bldg | Academy | **Diplomatic Institute** |
| Units | Spear / Sword / Axe / Scout / Light Cav / Noble | **Interceptor / Sentinel / Raider / Probe / Corsair / Envoy** |
| Unit classes | Infantry / Cavalry | **Capital / Strike** |
| Conquest currency | Gold coin | **Charter** |
| Capture meter | Loyalty | **Allegiance** |
| Losing everything | Rimmed | **Exiled to the Outer Rim** |
| New-player shield | Beginner protection | **Safe Harbor** |
| Logistics unit | Merchant | **Freighter** |
| Alliance | Alliance | **Coalition** |
| Roles | Leader / Officer / Member | **High Command / Officer / Operative** |
| War room | War room | **War Room** (keep — it's already perfect) |
| Chats | World chat / Alliance chat | **Sector Comms / Coalition Comms** |
| Events | Loot Race / Barb Hunt / Points Sprint | **Salvage Rush / Derelict Sweep / Expansion Sprint** |
| Badge | Badge | **Commendation** |
| Profile | Profile | **Service Record** |
| Attack banner | "Incoming attack!" | **"Hostiles inbound"** |
| Tutorial | Tutorial | **First Contact Protocol** |

### Why this set hangs together
Economy names are industrial (Foundry → Alloy → Cargo Bay), military names
are naval (Shipyard → fleet units → Hostiles inbound), conquest names are
political (Institute → Envoy → Charter → Allegiance → defection) — three
registers matching the three actual game systems, so the theme *teaches the
mechanics*. And the genre's cruelest moment gets its best name for free:
you're not rimmed, you're **exiled to the Outer Rim**.

### Cheapest-viable re-theme (if we ever do it)
All player-facing names above live in `packages/shared` config/labels and
mobile copy; DB enums can keep their values behind display-name mappings.
That makes the re-skin roughly a config + copy + icon pass — the engine
never knew it was medieval.
