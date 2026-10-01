-- Case-insensitive uniqueness for player names and alliance tags, enforced at
-- the DB. The app-level `mode: "insensitive"` pre-checks run outside the
-- insert transaction, so two concurrent registrations of "Bob"/"bob" could
-- both commit — exactly the visual-impersonation vector the checks document.
-- The route handlers already map P2002 on targets containing "name"/"tag" to
-- friendly errors, and these index names keep that mapping working.
CREATE UNIQUE INDEX "Player_worldId_name_ci_key" ON "Player" ("worldId", lower("name"));
CREATE UNIQUE INDEX "Alliance_worldId_tag_ci_key" ON "Alliance" ("worldId", lower("tag"));
