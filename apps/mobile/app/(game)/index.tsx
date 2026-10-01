import { Pressable, ScrollView, Text, View } from "react-native";
import { Alert } from "../../src/lib/alert";
import { router } from "expo-router";
import { useCancelBuild, useCancelCommand, useMe, useVillage, useVillages } from "../../src/api/hooks";
import { useGame } from "../../src/stores/game";
import { Countdown, useNow } from "../../src/components/Countdown";
import { Button, Card, ErrorNotice, Heading, QueryState, Row } from "../../src/components/ui";
import { SupportRecall } from "../../src/components/SupportRecall";
import { BUILDING_EMOJI, BUILDING_NAMES, colors, spacing, UNIT_EMOJI, UNIT_NAMES } from "../../src/theme";

export default function VillageScreen() {
  const { activeVillageId, setActiveVillage } = useGame();
  const { data: villagesData } = useVillages();
  const villageQuery = useVillage(activeVillageId);
  const { data: village, refetch } = villageQuery;
  const { data: me } = useMe();
  const cancelBuild = useCancelBuild();
  const cancelCommand = useCancelCommand();
  const now = useNow();

  if (!village) {
    return <QueryState query={villageQuery} label="Loading your village…" />;
  }

  const villages = villagesData?.villages ?? [];
  const tutorial = me?.tutorial;
  const ownUnits = village.units.filter((u) => !u.supportFromVillageId);
  const supportUnits = village.units.filter((u) => u.supportFromVillageId);

  const confirmCancel = (itemId: string) =>
    Alert.alert("Cancel construction?", "You will be refunded 90% of the cost.", [
      { text: "Keep building", style: "cancel" },
      { text: "Cancel it", style: "destructive", onPress: () => cancelBuild.mutate(itemId) },
    ]);

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: spacing.md }}>
      <ErrorNotice error={cancelBuild.error ?? cancelCommand.error} />
      {/* Header: name, switcher, coords, points, loyalty (Doc 04 §3.1) */}
      {villages.length > 1 && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: spacing.sm }}>
          {villages.map((v) => (
            <Pressable
              key={v.id}
              onPress={() => setActiveVillage(v.id)}
              style={{
                backgroundColor: v.id === village.id ? colors.blue : colors.card,
                paddingHorizontal: spacing.md,
                paddingVertical: spacing.xs,
                borderRadius: 16,
                marginRight: spacing.sm,
              }}
            >
              <Text style={{ color: colors.text, fontSize: 12 }}>{v.name}</Text>
            </Pressable>
          ))}
        </ScrollView>
      )}
      <Row style={{ marginBottom: spacing.md }}>
        <View>
          <Text style={{ color: colors.text, fontSize: 20, fontWeight: "800" }}>{village.name}</Text>
          <Text style={{ color: colors.textDim, fontSize: 12 }}>
            ({village.x}|{village.y}) · {village.points} points
          </Text>
        </View>
        {village.loyalty < 100 && (
          <View style={{ backgroundColor: colors.amber, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4 }}>
            <Text style={{ color: "#000", fontWeight: "700", fontSize: 12 }}>
              Loyalty {village.loyalty}
            </Text>
          </View>
        )}
      </Row>

      {/* Tutorial checklist (Doc 04 §7) */}
      {tutorial && tutorial.step < 5 && (
        <Card style={{ borderColor: colors.blue }}>
          <Heading>🏁 Getting started ({tutorial.step}/5)</Heading>
          {tutorial.steps.map((s) => (
            <Row key={s.step} style={{ marginBottom: 4 }}>
              <Text style={{ color: s.step <= tutorial.step ? colors.green : colors.text, fontSize: 13, flex: 1 }}>
                {s.step <= tutorial.step ? "✅" : "⬜"} {s.title}
              </Text>
              <Text style={{ color: colors.textDim, fontSize: 11 }}>{s.reward}</Text>
            </Row>
          ))}
        </Card>
      )}

      {/* Queues card (Doc 04 §3.1) */}
      <View style={{ marginBottom: spacing.md }}><Button title="Field guide: support, trade and conquest" onPress={() => router.push("/(game)/guide")} /></View>
      <Card>
        <Heading>⏳ Queues</Heading>
        {village.buildQueue.length === 0 && village.trainQueue.length === 0 ? (
          <Text style={{ color: colors.textDim }}>Nothing in progress — queue something!</Text>
        ) : (
          <>
            {village.buildQueue.map((item) => (
              <Row key={item.id} style={{ marginBottom: spacing.sm }}>
                <Text style={{ color: colors.text, flex: 1 }}>
                  {BUILDING_EMOJI[item.buildingType!]} {BUILDING_NAMES[item.buildingType!]} → {item.targetLevel}
                </Text>
                <Countdown to={item.completesAt} onComplete={() => void refetch()} />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Cancel ${BUILDING_NAMES[item.buildingType!]} construction`}
                  disabled={cancelBuild.isPending}
                  onPress={() => confirmCancel(item.id)}
                  hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
                  style={{ marginLeft: spacing.md, padding: spacing.xs }}
                >
                  <Text style={{ color: colors.red }}>✕</Text>
                </Pressable>
              </Row>
            ))}
            {village.trainQueue.map((item) => (
              <Row key={item.id} style={{ marginBottom: spacing.sm }}>
                <Text style={{ color: colors.text, flex: 1 }}>
                  {UNIT_EMOJI[item.unitType!]} {item.count}× {UNIT_NAMES[item.unitType!]}
                </Text>
                <Countdown to={item.completesAt} onComplete={() => void refetch()} />
              </Row>
            ))}
          </>
        )}
      </Card>

      {/* Building grid (Doc 04 §3.1) */}
      <Card>
        <Heading>🏗️ Buildings</Heading>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
          {Object.entries(village.buildings).map(([type, level]) => (
            <Pressable
              key={type}
              onPress={() => router.push("/(game)/village/buildings")}
              style={{
                width: "31%",
                backgroundColor: colors.cardAlt,
                borderRadius: 8,
                padding: spacing.sm,
                alignItems: "center",
              }}
            >
              <Text style={{ fontSize: 22 }}>{BUILDING_EMOJI[type]}</Text>
              <Text style={{ color: colors.text, fontSize: 11 }}>{BUILDING_NAMES[type]}</Text>
              <Text style={{ color: colors.textDim, fontSize: 11 }}>Lv {level}</Text>
            </Pressable>
          ))}
        </View>
        <View style={{ marginTop: spacing.md }}>
          <Button title="Upgrade buildings" onPress={() => router.push("/(game)/village/buildings")} />
        </View>
      </Card>

      {/* Army */}
      <Card>
        <Heading>🪖 Garrison</Heading>
        {ownUnits.length === 0 ? (
          <Text style={{ color: colors.textDim }}>No troops at home.</Text>
        ) : (
          ownUnits.map((u) => (
            <Row key={u.id} style={{ marginBottom: 4 }}>
              <Text style={{ color: colors.text }}>
                {UNIT_EMOJI[u.unitType]} {UNIT_NAMES[u.unitType]}
              </Text>
              <Text style={{ color: colors.text, fontVariant: ["tabular-nums"] }}>{u.count}</Text>
            </Row>
          ))
        )}
        {supportUnits.length > 0 && (
          <>
            <Text style={{ color: colors.green, marginTop: spacing.sm, fontWeight: "600" }}>
              Allied support
            </Text>
            {supportUnits.map((u) => (
              <Row key={u.id} style={{ marginBottom: 4 }}>
                <Text style={{ color: colors.textDim }}>
                  {UNIT_EMOJI[u.unitType]} {UNIT_NAMES[u.unitType]} · from {u.supportFromVillage?.name}
                </Text>
                <Text style={{ color: colors.textDim }}>{u.count}</Text>
              </Row>
            ))}
          </>
        )}
        <View style={{ flexDirection: "row", gap: spacing.sm, marginTop: spacing.md }}>
          <View style={{ flex: 1 }}>
            <Button title="Train" onPress={() => router.push("/(game)/village/barracks")} />
          </View>
          <View style={{ flex: 1 }}>
            <Button title="Rally point" onPress={() => router.push("/(game)/village/rally")} />
          </View>
          <View style={{ flex: 1 }}>
            <Button title="⚖️ Market" onPress={() => router.push("/(game)/village/market")} />
          </View>
        </View>
      </Card>

      {/* Movements */}
      {(village.supportSent ?? []).map((support) => <SupportRecall key={support.village.id} support={support} />)}
      {(village.commandsOut.length > 0 || village.returning.length > 0 || village.commandsIn.length > 0) && (
        <Card>
          <Heading>🏃 Movements</Heading>
          {village.commandsIn.map((c) => (
            <Row key={c.id} style={{ marginBottom: 4 }}>
              <Text style={{ color: c.kind === "ATTACK" ? colors.red : colors.green, flex: 1 }}>
                {c.kind === "ATTACK" ? "⚔️ Incoming attack" : "🛡️ Incoming support"} from{" "}
                {c.originVillage?.player?.name ?? c.originVillage?.name ?? "?"}
              </Text>
              <Countdown to={c.arrivesAt} onComplete={() => void refetch()} />
            </Row>
          ))}
          {village.commandsOut.map((c) => (
            <Row key={c.id} style={{ marginBottom: 4 }}>
              <Text style={{ color: colors.text, flex: 1 }}>
                ➡️ {c.kind} on {c.targetVillage?.name}
              </Text>
              <Countdown to={c.arrivesAt} onComplete={() => void refetch()} />
              {c.departedAt && now < new Date(c.departedAt).getTime() + 60_000 && (
                <Button title={`Cancel (${Math.ceil((new Date(c.departedAt).getTime() + 60_000 - now) / 1000)}s)`}
                  loading={cancelCommand.isPending} onPress={() => Alert.alert("Recall this march?", "Your troops will turn around and travel home.", [
                    { text: "Keep marching", style: "cancel" }, { text: "Recall march", onPress: () => cancelCommand.mutate(c.id) },
                  ])} />
              )}
            </Row>
          ))}
          {village.returning.map((c) => (
            <Row key={c.id} style={{ marginBottom: 4 }}>
              <Text style={{ color: colors.textDim, flex: 1 }}>↩️ Troops returning</Text>
              <Countdown to={c.arrivesAt} onComplete={() => void refetch()} />
            </Row>
          ))}
        </Card>
      )}
    </ScrollView>
  );
}
