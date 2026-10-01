# Feature Ideas, Events & Monetization — Research-Backed Brainstorm

**Status: ideas + discussion only, no commitments.** Based on web research
into the genre's ancestors (Tribal Wars, Travian, OGame), its current
top-grossing descendants (Whiteout Survival, Last War), slow-async design
outliers (Neptune's Pride, Subterfuge), live-ops practice, and the 2025/26
regulatory climate. Sources at the end. Read alongside
`pm-onboarding.md` (what exists) and `naming-review.md` (what to call it).

---

## Where these ideas went (added 2026-08-13)

This doc did its job — two follow-up docs now take the brainstorm to the
next altitude, and they are where new discussion should happen:

- **`roadmap-proposals.md`** — nine of the ideas below (morale + night
  protection, world victory + Hall of Fame, achievements + daily quests,
  diplomacy + war ledger, the Commander's License, the farm assistant,
  watchtower/fakes, research + siege tier, shared intel pins) developed
  into designed proposals: mechanics with numbers on the shared-config
  scale, server surfaces, anti-abuse notes, T-shirt sizes.
- **`live-ops-calendar.md`** — Part 2's event taxonomy turned into a
  concrete 8-week rotating calendar on the existing event engine, with
  six new event types specced (`ProgressKind` hooks, prize curves on the
  20k scale, per-type anti-collusion rules).

Context that has shifted since this doc was written: the anti-pushing
holes it treats as open (direct sends, lopsided offers, self-attack
shuttling) were **closed** by the August 2026 fix waves — see
`pm-onboarding.md` §7 — so event and monetization designs can now assume
a hardened economy layer rather than designing around the leaks.

---

## Part 0 — What the research says (digest)

**1. The genre's monetization playbook is 20 years old and it works.**
Tribal Wars sells a *premium account* (interface + automation: Account
Manager auto-queues buildings, Farm Assistant streamlines barb farming, 50%
build-time reduction for points) plus a *Premium Exchange* (points ↔
resources — that one crosses into pay-for-power). OGame sells *officers*
(timed % bonuses: production, research, fleet slots) via Dark Matter, which
is also **earnable in-game** through expeditions (~1 in 10 drop) — free
players stay inside the same economy. Travian's Gold Club draws the most
pay-to-win criticism of the three; its devs openly defend it as
keep-the-lights-on. Lesson: **convenience/automation sells and offends
nobody; buying resources or speed offends everyone and still sells.** We
have to pick a lane deliberately.

**2. The modern top-grossers won by simplifying and by live-ops cadence,
not by deeper strategy.** Last War (~$1.1B/yr) and Whiteout Survival (#3
grossing) layered minigame onboarding, ruthless event cadence (a dozen+
recurring events: personal-growth events, alliance-teamwork events,
cross-server wars), time-limited currencies/stores, and near-continuous
seasonal content on a 4X core. Event-specific battle passes reportedly out-
earn standard monthly passes by 25–40%. We should steal the *cadence
discipline* and the event taxonomy — personal vs. alliance vs. cross-world —
without importing their aggression.

**3. The genre's known killers are structural, and we inherit all of them.**
Community post-mortems repeat the same three: (a) **late joiners are
doomed** — joining an established world is pointless; (b) **mega-alliances
snowball** until the world is decided but not finished; (c) **fatigue** —
the always-on clock burns players out (night attacks, vacation guilt;
"account sitting" exists as a folk remedy). Any roadmap that doesn't attack
these three is decorating the deck chairs.

**4. Worlds must end.** Tribal Wars ends worlds via dominance-held-for-N-days;
Tribal Wars 2 uses province-based Victory Points. Endgames create urgency,
give closure, produce winners (who churn happily instead of bitterly), and
feed a fresh-world cadence that solves the late-joiner problem at the
calendar level. We currently have no end-of-world at all — this is our
single biggest structural gap.

**5. Slow-async games monetize trust and run on diplomacy.** Neptune's
Pride and Subterfuge are proof that week-long pacing is a *feature* for
adults with jobs — their fun is unenforced pacts and timed betrayal.
Subterfuge was explicitly designed as "Neptune's Pride for people with
kids." Our check-in cadence is the same demographic; features that deepen
diplomacy (treaties, shared intel, coordinated ops) are cheap and on-thesis.

**6. Regulation is coming for the dark patterns.** The EU's Digital
Fairness Act (draft expected ~now) targets loot boxes, layered virtual
currencies, pay-to-progress aimed at minors, and hidden real-money pricing;
Belgium already bans paid loot boxes outright. Building clean now —
no gacha, single transparent currency or direct pricing, real-money values
shown — is both ethics and cheap future-proofing.

---

## Part 1 — Feature ideas (gameplay)

Ranked loosely by leverage-per-effort within each group. ⭐ = my picks for a
first wave.

### A. Endgame & seasons (attacks killer #1, #2, #4)

- ⭐ **World victory conditions** — dominance model (alliance holds ≥X% of
  all player villages for N consecutive days → wins the world). Server
  tech is trivial (we already compute rankings); product value is enormous.
  Winners get permanent profile trophies (we already have badges),
  world gets ARCHIVED (state already exists), rematch world spawns.
- ⭐ **Season calendar** — worlds open on a schedule with advertised
  rulesets ("Sector 9: 2× speed, opens Friday"). Solves late-joiner doom:
  there's always a fresh start soon. Pairs with world speed we already have.
- **Speed rounds** — 5–10× worlds lasting days, weekend-tournament style
  (a Tribal Wars classic). Great re-engagement + testing ground for balance
  changes; also the natural home for prize events.
- **Legacy/prestige meta-progression** — a thin cross-world profile layer:
  lifetime trophies, veteran cosmetic frames, maybe small starter
  conveniences (never combat power). Gives world-end losers a reason to
  re-roll instead of quit.

### B. Anti-snowball & fairness (attacks killer #2)

- ⭐ **Morale** (genre-standard, we lack it): attacking players far below
  your size applies a combat malus. One formula in shared config + combat
  engine; hugely protective of the mid-game population.
- **Alliance size caps / support-lock tiers** — hard member caps per world
  (small worlds 20, large 50) prevent the 200-member blob; TW2-style
  victory-points-by-territory also structurally favors multiple contenders.
- **Night/vacation protection** (attacks killer #3): configurable per-world
  "night bonus" (defense multiplier during owner-set 8h window) and/or
  limited **vacation mode** (account frozen + unattackable, cooldown-gated).
  Alternatively formalize the folk remedy: **account sitting** — grant a
  trusted player limited control while away (needs careful authz scope; we
  already have the role machinery to express it).
- **Catch-up mechanics for late joiners**: stronger starting protection on
  older worlds, scaling starter resources by world age, or "frontier zones"
  — new map rings that open with local-only protection.

### C. Depth for the existing loop

- ⭐ **Achievements** — genre staple, pure retention, cheap: we already
  have badges + report plumbing. Tiered (loot 10k/100k/1M…), surfaced on
  profiles.
- **Second village founding** (Settler path) — currently conquest is the
  only expansion route; classic genre design lets you *found* on empty
  tiles too (Travian settlers). Big feature, big payoff: gives sim-city
  players a non-violent expansion fantasy and makes map geography matter.
- **Daily quest board** — 3 rotating tasks/day (raid X, trade Y, train Z)
  with small resource rewards. Extends the tutorial system we already have
  (auto-claim machinery exists) into a permanent daily hook.
- **Barbarian growth & variety** — barbs that slowly level themselves,
  rare "rich derelicts" with guard troops, occasional roaming NPC raids to
  give PvE pressure and make defense matter before first PvP contact.
- **Unit roster expansion** — genre-canon gaps: a siege unit (Ram —
  damages Wall in battle; Wall multiplier already in the engine), a heavy
  defensive cavalry, a resource-carrier (non-combat mass-loot wagon).
  Each is one shared-config entry + combat weighting.
- **Simple research/tech tree** at the Academy — per-village or per-player
  unit upgrades (attack/defense %). Deepens mid-game decisions; classic.

### D. Diplomacy & social depth (lesson #5 — cheap, on-thesis)

- ⭐ **Formal alliance diplomacy** — declared relations between alliances:
  Ally / NAP (non-aggression pact) / War. Even purely *declarative* (map
  coloring, war-room and report annotations, feed announcements) it
  transforms world politics. Enforcement optional and arguably undesirable —
  Neptune's Pride proves unenforced pacts + possible betrayal *are* the
  game.
- **Shared alliance intel** — scout reports auto-shared to the war room;
  target bookmarking; a shared "ops board" for coordinated attack timing
  (the spreadsheet-and-Discord workflow, productized).
- **Coordinated strike planner** — pick a target + arrival time, the app
  computes each member's required launch time and pushes reminders. The
  killer alliance feature in this genre; everything needed (travel-time
  math, push infra) already exists.
- **Player notes & bookmarks** — private notes on players/villages
  (Tribal Wars premium sells this; we could make it free).
- **In-app messaging (DMs)** — currently chat-only; direct negotiation is
  where diplomacy actually happens. Needs moderation tooling first
  (report/block), see pm-onboarding §12.

---

## Part 2 — Event ideas (live-ops)

We have the rarest asset: an **auto-rotating event engine with atomic
payouts and badges already built.** Every idea below is a new event type on
existing rails unless marked [new-system].

### Recurring solo events (rotate into the existing 3)
- **Defense Day** — score = defensive kills at home or in support. Finally
  rewards turtles; pairs beautifully with war-room usage.
- **Architect Sprint** — score = building levels completed. Sim-city
  players get their event; trivially derived from build-complete events.
- **Trade Baron** — score = resources moved through accepted market offers
  (self-trades excluded — the anticheat doc already flags collusion, so
  score only counter-party-diverse volume).
- **Scout Week** — score = successful scouts on distinct targets.
- **Expedition Lottery** [new-system, OGame-inspired]: send troops on a
  timed "expedition" to map edges for randomized (server-rolled) small
  rewards incl. slivers of premium currency — the earnable-premium loop
  that keeps free players in the economy. ⚠ randomized rewards must stay
  *free-only* to stay clean under EU trajectory (see Part 3).

### Alliance events (the biggest gap vs. modern top-grossers)
- ⭐ **Alliance Mobilization-style checklist** — a shared task grid
  (raid/train/build/trade quotas); every member's completions fill an
  alliance meter with tiered rewards for all. The single most-copied event
  in the modern 4X canon, and our event engine + task detection (report
  hooks) covers most of it.
- **Alliance vs. Alliance scored war** — two matched alliances, one week,
  points for offense/defense against the paired rival only. Matchmaking by
  rank; concludes with reports + badges for both sides.
- **King of the Derelict** [new-system] — spawn a special neutral village;
  the alliance *holding* it at the deadline (support stationed inside — the
  mechanics literally exist) wins a world-visible buff or prize. Creates a
  scheduled world-scale battle: appointment TV.

### Calendar & seasonal
- **Weekend flash events** (12–48h): double loot, half build times, market
  fee holiday. One config knob each; cheap variety between 48h majors.
- **Seasonal worlds** — quarterly themed rounds with mutators ("no
  beginner protection," "double speed," "fog of war"), feeding the season
  calendar from Part 1-A.
- **World-first races** — permanent one-time honors per world (first
  Academy, first capture, first 10k points) — zero-cost prestige content
  that also produces organic social-feed moments.

### Cadence discipline (the actual lesson from Last War/WoS)
Target state: at any moment a player has (1) one solo event live, (2) one
alliance event live or imminent, (3) one calendar landmark visible (world
opening / endgame phase / seasonal). Our engine already guarantees (1);
(2) and (3) are the roadmap.

---

## Part 3 — Monetization discussion

### Constraints we should self-impose (and why)

1. **No pay-for-power.** The genre's 20-year verdict: Premium-Exchange-style
   resource buying is the single most resented feature in these games'
   communities, and its absence is a *marketable differentiator* ("fair
   PvP" is an acquisition pitch in 2026).
2. **Regulation-proof by construction** (EU Digital Fairness Act
   trajectory): no paid loot boxes/gacha, no layered virtual currencies —
   price things in real money or one transparent currency with real-value
   display, no pay-to-progress mechanics aimed at minors, refund-friendly.
   Everything below passes that filter today.
3. **Whales can't buy wins here anyway** — real-time troop economics cap
   spending's power ceiling. Lean into breadth (many small subscribers)
   over depth (few whales). This matches the genre's proven premium-account
   economics.

### The recommended stack (three layers)

**Layer 1 — Commander's License (subscription, the workhorse).**
The existing `premiumUntil` hook, finally sold. Monthly/season-length.
Contents (all convenience/automation, all genre-proven sellers):
- 4 build-queue slots (already implemented!) and a deeper training queue
- **Auto-farm assistant** — one-tap repeat-raids on bookmarked barbs
  (Tribal Wars' Farm Assistant is *the* premium seller in this genre)
- **Build templates** — auto-queue toward a saved village plan (their
  Account Manager)
- Advanced report filters/exports, unlimited player notes, extra bookmark
  slots, cosmetic profile frame
- Explicitly **not** included: resources, troops, speed, combat bonuses.

**Layer 2 — Season Pass (per-world event track).**
Free track + paid track over the world's season/event calendar; progress
by playing (the daily quest board and events feed it). Rewards: cosmetics
(village skins, map banners, chat flair), profile trophies, License
time-slivers, maybe small resource *boosts on the free track* (generosity
on the free track is what makes paid tracks feel fair). Event-specific
passes are the highest-performing pattern in current live-ops data —
but per-*world* passes match our structure better than per-event.

**Layer 3 — Cosmetics & identity (direct purchase, no boxes).**
Village/colony skins visible on the map, alliance banner customization,
report/chat flair, name-change token, world-transfer token. Alliance-level
cosmetics are underexplored genre-wide and our social layer is strong.

### Things to explicitly reject (and say so publicly)
- Premium Exchange / resource packs (power)
- Timer skips for real money (power in disguise; also the mechanic
  regulators name-check)
- Paid loot boxes / random bundles (regulatory + ethical)
- Multiple stacked currencies obscuring price (regulatory trajectory)
- Pay-gated slots for *core* play (worlds, alliance membership)

A short public "fairness charter" in-app converts these constraints into
marketing. Genre veterans are the exact audience that reads such things.

### Open questions for the team
1. Subscription price point & whether License is per-account or per-world
   (recommend per-account; per-world punishes our own multi-world feature).
2. Does auto-farm cross the automation line our anticheat doc worries
   about? (Counterpoint: selling it *bounds* it — TW's answer for 15 years.
   Whatever the licensed assistant can do defines the botting-detection
   baseline for everyone else.)
3. Earnable premium (OGame model — expedition slivers): great for economy
   inclusion, but complicates "one transparent price." Season-pass License
   slivers may be the cleaner version of the same idea.
4. Regional pricing + minors policy (DFA pressure will force a stance;
   better to have one early).

---

## Part 4 — If I had to pick five

| # | Item | Why first |
|---|---|---|
| 1 | **World victory conditions + season calendar** | Fixes the genre's biggest structural killers; everything else compounds on it |
| 2 | **Alliance Mobilization event** | Biggest engagement gap vs. modern winners; mostly existing rails |
| 3 | **Commander's License** | The premium hook already exists unwired; genre-proven, regulation-clean |
| 4 | **Morale + night protection** | Cheap formulas, massive mid-population retention protection |
| 5 | **Formal diplomacy (declared relations)** | Cheap, deepens the actual endgame (politics), differentiates vs. modern zombie-4X |

Prerequisite for all of it: **analytics** (pm-onboarding Part 3 #1). Every
idea above needs a baseline funnel to measure against, and we currently
have none.

---

## Sources

- [Tribal Wars Premium — official wiki](https://help.tribalwars.net/wiki/Premium)
- [Tribal Wars Premium Exchange — support](https://support.innogames.com/kb/TribalWars/en_DK/1268)
- [Tribal Wars world ending — official wiki](https://help.tribalwars.net/wiki/World_ending)
- [Tribal Wars 2 Victory Points — support](https://support.innogames.com/kb/TribalWars2/en_DK/1585)
- [Travian Gold/Plus/Gold Club features — support](https://support.travian.com/en/support/solutions/articles/7000061561-available-gold-plus-gold-club-features)
- [Travian crewchat on Gold criticism](https://travianchampions.wordpress.com/2009/12/20/travian-crewchat-report-part-1-2/)
- [OGame — Wikipedia](https://en.wikipedia.org/wiki/OGame)
- [OGame expeditions guide](https://ogame.life/ogame/blog/ogame-expeditions-the-complete-guide-to-fleet-composition-rewards-and-automation)
- [Naavik — How Last War is winning the 4X game](https://naavik.co/digest/how-last-war-is-winning-the-4x-game/)
- [Naavik — Century Games' 4X portfolio strategy](https://naavik.co/digest/century-games-4x-portfolio-strategy/)
- [AppMagic — Lessons from Last War and Whiteout Survival](https://appmagic.rocks/research/new-four-x-strategies)
- [BlueStacks — Whiteout Survival recurring events guide](https://www.bluestacks.com/blog/game-guides/white-out-survival/wos-recurring-events-guide-en.html)
- [GameRefinery — 12 ways to take battle passes to the next level](https://www.gamerefinery.com/12-ways-to-take-battle-passes-to-the-next-level-in-mobile-games/)
- [GameRefinery — Live events tracker](https://www.gamerefinery.com/live-events-tracker/)
- [GameRefinery — Hero Wars events strategy](https://www.gamerefinery.com/how-nexters-hero-wars-stayed-on-top-with-a-winning-events-strategy/)
- [AppFollow — Mobile game monetization playbook](https://appfollow.io/blog/mobile-game-monetization)
- [Game Developer — Designing for the long game in Subterfuge](https://www.gamedeveloper.com/design/-a-brawl-and-a-race-designing-for-the-long-game-in-i-subterfuge-i-)
- [Game Developer — The icy grandeur of Neptune's Pride](https://www.gamedeveloper.com/game-platforms/analysis-the-icy-grandeur-of-i-neptune-s-pride-i-)
- [Neptune's Pride — Wikipedia](https://en.wikipedia.org/wiki/Neptune%27s_Pride)
- [European Parliament — protecting online gamers](https://www.europarl.europa.eu/topics/en/article/20230112STO66402/five-ways-the-european-parliament-wants-to-protect-online-gamers)
- [Osborne Clarke — Digital Fairness Act & video games](https://www.osborneclarke.com/insights/digital-fairness-act-unpacked-specific-features-digital-products-particularly-those-common)
- [Freshfields — DFA implications for game developers](https://technologyquotient.freshfields.com/post/102ltio/the-eus-proposed-digital-fairness-act-a-game-developers-guide-to-potential-imp)
- [Promise Legal — Loot box laws by jurisdiction](https://blog.promise.legal/loot-box-laws-game-developers/)
- [Theory Class — Tribal Wars / Travian structural analysis](https://theoryclass.wordpress.com/2010/12/06/tribal-wars-travian/)
- [Trustpilot — Tribal Wars player reviews](https://www.trustpilot.com/review/www.tribalwars.net)
