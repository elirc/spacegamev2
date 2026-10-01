import { useMemo, useState } from "react";
import { Modal, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { router } from "expo-router";
import { UNITS, distance, travelTimeMs, type UnitType } from "@warband/shared";
import { useMap, useMe, useVillage } from "../../src/api/hooks";
import type { MapVillage } from "../../src/api/types";
import { useGame } from "../../src/stores/game";
import { Button, Card, Heading, Row } from "../../src/components/ui";
import { colors, spacing, UNIT_NAMES } from "../../src/theme";

const VIEW = 15; // 15×15 viewport (Doc 04 §3.2)

const tileColor = (relation: MapVillage["relation"] | null) => {
  switch (relation) {
    case "self": return colors.blue;
    case "alliance": return colors.green;
    case "enemy": return colors.red;
    case "barbarian": return "#4B5563"; // grey
    default: return "#111827"; // empty, dark
  }
};

export default function MapScreen() {
  const { activeVillageId, setRallyPrefill } = useGame();
  const { data: home } = useVillage(activeVillageId);
  const { data: me } = useMe();
  const [center, setCenter] = useState<{ x: number; y: number } | null>(null);
  const [gotoText, setGotoText] = useState("");
  const [selected, setSelected] = useState<MapVillage | null>(null);

  const cx = center?.x ?? home?.x ?? 250;
  const cy = center?.y ?? home?.y ?? 250;
  const { data, error, refetch } = useMap(cx, cy, 8);

  const byCoord = useMemo(() => {
    const m = new Map<string, MapVillage>();
    for (const v of data?.villages ?? []) m.set(`${v.x},${v.y}`, v);
    return m;
  }, [data]);

  const half = Math.floor(VIEW / 2);
  // server mapQuerySchema bounds coordinates to 0..1000 — clamp so panning to
  // the edge keeps working instead of 400ing
  const clamp = (n: number) => Math.max(0, Math.min((me?.world.size ?? 500) - 1, n));
  const pan = (dx: number, dy: number) => setCenter({ x: clamp(cx + dx), y: clamp(cy + dy) });

  const goTo = () => {
    const m = gotoText.match(/(\d+)[|,:\s]+(\d+)/);
    if (m) setCenter({ x: clamp(parseInt(m[1], 10)), y: clamp(parseInt(m[2], 10)) });
  };

  const prefillRally = (kind: "ATTACK" | "SUPPORT" | "SCOUT") => {
    if (!selected) return;
    setRallyPrefill({
      targetVillageId: selected.id,
      targetName: selected.name,
      x: selected.x,
      y: selected.y,
      kind,
      relation: selected.relation,
    });
    setSelected(null);
    router.push("/(game)/village/rally");
  };

  return (
    <ScrollView contentContainerStyle={{ padding: spacing.md }}>
      <Row style={{ marginBottom: spacing.sm, gap: spacing.sm }}>
        <TextInput
          accessibilityLabel="Map coordinates x and y"
          style={{ backgroundColor: colors.card, color: colors.text, borderRadius: 8, padding: 8, flex: 1 }}
          placeholder="Go to x|y"
          placeholderTextColor={colors.textDim}
          value={gotoText}
          onChangeText={setGotoText}
          onSubmitEditing={goTo}
        />
        <Button title="Go" onPress={goTo} />
      </Row>

      {error ? (
        <Row style={{ marginBottom: spacing.sm }}>
          <Text style={{ color: colors.red, fontSize: 12, flex: 1 }}>
            Map failed to load{error instanceof Error ? `: ${error.message}` : ""}
          </Text>
          <Button title="Retry" onPress={() => void refetch()} />
        </Row>
      ) : null}

      {/* grid */}
      <View style={{ aspectRatio: 1, width: "100%", maxWidth: 520, alignSelf: "center" }}>
        {Array.from({ length: VIEW }, (_, row) => (
          <View key={row} style={{ flexDirection: "row", flex: 1 }}>
            {Array.from({ length: VIEW }, (_, col) => {
              const x = cx - half + col;
              const y = cy - half + row;
              const v = byCoord.get(`${x},${y}`) ?? null;
              return (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={v ? `${v.name}, ${v.relation}, coordinates ${x}, ${y}` : `Empty tile ${x}, ${y}`}
                  accessible={!!v}
                  key={col}
                  onPress={() => v && setSelected(v)}
                  style={{
                    flex: 1,
                    margin: 0.5,
                    backgroundColor: tileColor(v?.relation ?? null),
                    borderRadius: 2,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {v && <Text style={{ fontSize: 6, color: colors.text }}>▪</Text>}
                </Pressable>
              );
            })}
          </View>
        ))}
      </View>

      {/* pan buttons */}
      <View style={{ alignItems: "center", marginTop: spacing.sm }}>
        <Button title="▲" accessibilityLabel="Pan map north" onPress={() => pan(0, -5)} />
        <Row style={{ gap: spacing.xl, marginVertical: spacing.xs }}>
          <Button title="◀" accessibilityLabel="Pan map west" onPress={() => pan(-5, 0)} />
          <Text style={{ color: colors.textDim, fontVariant: ["tabular-nums"] }}>
            ({cx}|{cy})
          </Text>
          <Button title="▶" accessibilityLabel="Pan map east" onPress={() => pan(5, 0)} />
        </Row>
        <Button title="▼" accessibilityLabel="Pan map south" onPress={() => pan(0, 5)} />
      </View>

      {/* tile sheet (Doc 04 §3.2) */}
      <Modal visible={!!selected} transparent animationType="slide" onRequestClose={() => setSelected(null)}>
        <Pressable style={{ flex: 1 }} onPress={() => setSelected(null)} />
        <View style={{ backgroundColor: colors.card, borderTopLeftRadius: 16, borderTopRightRadius: 16, padding: spacing.lg }}>
          {selected && home && (
            <ScrollView>
              <Heading>
                {selected.name} ({selected.x}|{selected.y})
              </Heading>
              <Text style={{ color: colors.textDim, marginBottom: spacing.sm }}>
                {selected.relation === "barbarian"
                  ? "Barbarian village"
                  : `${selected.ownerName}${selected.allianceTag ? ` [${selected.allianceTag}]` : ""}`}
                {" · "}{selected.points} points ·{" "}
                {distance({ x: home.x, y: home.y }, { x: selected.x, y: selected.y }).toFixed(1)} tiles away
              </Text>
              <Card>
                {(Object.keys(UNITS) as UnitType[]).map((t) => {
                  // shared travelTimeMs — same rounding as the server, so the
                  // preview tracks any future formula change
                  const mins =
                    travelTimeMs(
                      { x: home.x, y: home.y },
                      { x: selected.x, y: selected.y },
                      UNITS[t].speedMinPerTile,
                      home.worldSpeed,
                    ) / 60_000;
                  const h = Math.floor(mins / 60);
                  const m = Math.round(mins % 60);
                  return (
                    <Row key={t} style={{ marginBottom: 2 }}>
                      <Text style={{ color: colors.textDim, fontSize: 12 }}>{UNIT_NAMES[t]}</Text>
                      <Text style={{ color: colors.text, fontSize: 12 }}>
                        {h > 0 ? `${h}h ` : ""}{m}m
                      </Text>
                    </Row>
                  );
                })}
              </Card>
              {selected.relation !== "self" && (
                <View style={{ flexDirection: "row", gap: spacing.sm }}>
                  <View style={{ flex: 1 }}>
                    <Button title="⚔️ Attack" danger onPress={() => prefillRally("ATTACK")} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Button title="🛡️ Support" onPress={() => prefillRally("SUPPORT")} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Button title="🕵️ Scout" onPress={() => prefillRally("SCOUT")} />
                  </View>
                </View>
              )}
            </ScrollView>
          )}
        </View>
      </Modal>
    </ScrollView>
  );
}
