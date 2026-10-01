import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { EVENT_LABELS } from "@warband/shared";
import { useEvents, useMe, useRankings } from "../../src/api/hooks";
import { Countdown } from "../../src/components/Countdown";
import { Button, Card, EmptyState, QueryState, Row } from "../../src/components/ui";
import { colors, spacing } from "../../src/theme";

export default function CompeteScreen() {
  const [tab, setTab] = useState<"events" | "rankings">("events");
  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", padding: spacing.md, gap: spacing.sm }}>
        {(["events", "rankings"] as const).map((t) => (
          <Pressable
            key={t}
            onPress={() => setTab(t)}
            style={{
              flex: 1,
              backgroundColor: tab === t ? colors.blue : colors.card,
              borderRadius: 8,
              paddingVertical: 8,
              alignItems: "center",
            }}
          >
            <Text style={{ color: colors.text, fontWeight: "600" }}>
              {t === "events" ? "🏆 Events" : "📊 Rankings"}
            </Text>
          </Pressable>
        ))}
      </View>
      {tab === "events" ? <EventsTab /> : <RankingsTab />}
    </View>
  );
}

function EventsTab() {
  const query = useEvents();
  const { data } = query;
  const { data: me } = useMe();
  const events = data?.events ?? [];
  if (!data) return <QueryState query={query} label="Loading events…" />;

  return (
    <ScrollView contentContainerStyle={{ padding: spacing.md }}>
      {events.length === 0 && (
        <EmptyState title="No events yet" body="A new world event starts within the hour — check back!" />
      )}
      {events.map((event) => {
        const label = EVENT_LABELS[event.type as keyof typeof EVENT_LABELS];
        const active = event.status === "ACTIVE";
        const scheduled = event.status === "SCHEDULED";
        return (
          <Card key={event.id} style={active ? { borderColor: colors.blue } : undefined}>
            <Row>
              <Text style={{ color: colors.text, fontWeight: "800", fontSize: 15 }}>
                {event.title}
              </Text>
              <Text
                style={{
                  color: active ? colors.green : scheduled ? colors.amber : colors.textDim,
                  fontWeight: "700",
                  fontSize: 12,
                }}
              >
                {event.status}
              </Text>
            </Row>
            <Text style={{ color: colors.textDim, fontSize: 12, marginBottom: 4 }}>
              {label?.description}
            </Text>
            <Row style={{ marginBottom: 4 }}>
              <Text style={{ color: colors.textDim, fontSize: 12 }}>
                {scheduled ? "Starts in" : active ? "Ends in" : "Finished"}
              </Text>
              {(scheduled || active) && (
                <Countdown to={scheduled ? event.startsAt : event.endsAt} />
              )}
            </Row>
            <Text style={{ color: colors.amber, fontSize: 12, marginBottom: spacing.sm }}>
              Prize pool: 🪵{event.prizeWood} 🧱{event.prizeClay} ⛏️{event.prizeIron} (top 3 split
              50/30/20, winner gets a badge)
            </Text>
            {!scheduled && (
              <>
                <Text style={{ color: colors.blue, fontSize: 13, fontWeight: "700", marginBottom: 4 }}>
                  Your score: {Math.floor(event.myScore)}
                </Text>
                {event.standings.slice(0, 5).map((s, i) => (
                  <Row key={s.playerId} style={{ marginBottom: 2 }}>
                    <Text
                      style={{
                        color: s.name === me?.name ? colors.blue : colors.text,
                        fontSize: 13,
                      }}
                    >
                      {i === 0 ? "🥇" : i === 1 ? "🥈" : i === 2 ? "🥉" : ` ${i + 1}.`} {s.name}
                    </Text>
                    <Text style={{ color: colors.textDim, fontVariant: ["tabular-nums"], fontSize: 13 }}>
                      {Math.floor(s.score)}
                    </Text>
                  </Row>
                ))}
                {event.standings.length === 0 && (
                  <Text style={{ color: colors.textDim, fontSize: 12 }}>
                    No scores yet — be the first!
                  </Text>
                )}
              </>
            )}
          </Card>
        );
      })}
    </ScrollView>
  );
}

function RankingsTab() {
  const { data: me } = useMe();
  const [type, setType] = useState<"players" | "alliances">("players");
  const query = useRankings(type);
  const { data, fetchNextPage, hasNextPage } = query;
  if (!data) return <QueryState query={query} label="Loading rankings…" />;
  // offset paging can repeat a row across pages when standings shift between
  // fetches — dedupe by id (keep first occurrence) so React keys stay unique
  const seen = new Set<string>();
  const rows = (data?.pages.flatMap((p) => p.rankings) ?? []).filter((r) => {
    if (seen.has(r.id)) return false;
    seen.add(r.id);
    return true;
  });

  return (
    <ScrollView contentContainerStyle={{ padding: spacing.md }}>
      <View style={{ flexDirection: "row", gap: spacing.sm, marginBottom: spacing.sm }}>
        {(["players", "alliances"] as const).map((t) => (
          <Pressable
            key={t}
            onPress={() => setType(t)}
            style={{
              flex: 1,
              backgroundColor: type === t ? colors.blue : colors.cardAlt,
              borderRadius: 8,
              paddingVertical: 6,
              alignItems: "center",
            }}
          >
            <Text style={{ color: colors.text }}>{t === "players" ? "Players" : "Alliances"}</Text>
          </Pressable>
        ))}
      </View>
      <Card>
        {rows.map((r) => (
          <Row key={r.id} style={{ marginBottom: 4 }}>
            <Text style={{ color: r.name === me?.name ? colors.blue : colors.text, flex: 1 }}>
              {r.rank}. {type === "alliances" ? `[${r.tag}] ` : ""}
              {r.name}
              {r.allianceTag ? ` [${r.allianceTag}]` : ""}
            </Text>
            <Text style={{ color: colors.textDim, fontVariant: ["tabular-nums"] }}>{r.points}</Text>
          </Row>
        ))}
        {rows.length === 0 && <Text style={{ color: colors.textDim }}>Nobody here yet.</Text>}
      </Card>
      {hasNextPage && <Button title="More" onPress={() => void fetchNextPage()} />}
    </ScrollView>
  );
}
