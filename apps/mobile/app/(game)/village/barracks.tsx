import { useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { UNITS, UNIT_UNLOCK_BARRACKS, unitCost, type UnitType } from "@warband/shared";
import { useTrain, useVillage } from "../../../src/api/hooks";
import { useGame } from "../../../src/stores/game";
import { Button, Card, CostRow, DisabledReason, Heading, Row } from "../../../src/components/ui";
import { colors, spacing, UNIT_EMOJI, UNIT_NAMES } from "../../../src/theme";

export default function BarracksScreen() {
  const { activeVillageId } = useGame();
  const { data: village } = useVillage(activeVillageId);
  const train = useTrain(activeVillageId);
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  if (!village) return null;
  const barracks = village.buildings.BARRACKS;
  const freePop = village.popCap - village.popUsed;

  return (
    <ScrollView contentContainerStyle={{ padding: spacing.md }}>
      <Heading>
        🛡️ Barracks Lv {barracks} · Free population: {freePop}
      </Heading>
      {barracks < 1 && (
        <Card>
          <Text style={{ color: colors.textDim }}>Build a Barracks to train troops.</Text>
        </Card>
      )}
      {error ? <Text style={{ color: colors.red, marginBottom: spacing.sm }}>{error}</Text> : null}
      {(Object.keys(UNITS) as UnitType[]).map((type) => {
        const stats = UNITS[type];
        const unlock = UNIT_UNLOCK_BARRACKS[type];
        const locked = barracks < unlock;
        const needsAcademy = (stats.isNoble ?? false) && village.buildings.ACADEMY < 1;
        const count = parseInt(counts[type] ?? "", 10) || 0;
        const cost = unitCost({ [type]: Math.max(1, count) });
        const maxByPop = Math.floor(freePop / stats.pop);
        return (
          <Card key={type}>
            <Row>
              <View style={{ flex: 1 }}>
                <Text style={{ color: colors.text, fontWeight: "700" }}>
                  {UNIT_EMOJI[type]} {UNIT_NAMES[type]}
                </Text>
                <Text style={{ color: colors.textDim, fontSize: 11 }}>
                  ⚔{stats.attack} 🛡{stats.defInf}/{stats.defCav} · {stats.speedMinPerTile} min/tile ·
                  carry {stats.carry} · pop {stats.pop}
                </Text>
                <View style={{ marginTop: 4 }}>
                  <CostRow cost={UNITS[type].cost} available={village} />
                </View>
                {locked && <DisabledReason reason={`Requires Barracks level ${unlock}`} />}
                {needsAcademy && <DisabledReason reason="Requires an Academy" />}
              </View>
              {!locked && !needsAcademy && (
                <View style={{ alignItems: "flex-end", gap: 4 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    <TextInput
                      style={{
                        backgroundColor: colors.cardAlt,
                        color: colors.text,
                        borderRadius: 6,
                        width: 64,
                        padding: 6,
                        textAlign: "center",
                      }}
                      keyboardType="number-pad"
                      placeholder="0"
                      placeholderTextColor={colors.textDim}
                      value={counts[type] ?? ""}
                      onChangeText={(t) => setCounts((c) => ({ ...c, [type]: t }))}
                    />
                    <Pressable
                      onPress={() => setCounts((c) => ({ ...c, [type]: String(maxByPop) }))}
                    >
                      <Text style={{ color: colors.blue, fontSize: 12 }}>max</Text>
                    </Pressable>
                  </View>
                  <Button
                    title="Train"
                    disabled={count < 1}
                    loading={train.isPending}
                    onPress={() => {
                      setError(null);
                      train.mutate(
                        { unitType: type, count },
                        {
                          onError: (err) => setError(err instanceof Error ? err.message : "Failed"),
                          onSuccess: () => setCounts((c) => ({ ...c, [type]: "" })),
                        },
                      );
                    }}
                  />
                </View>
              )}
            </Row>
            {count > 0 && <Text style={{ color: colors.textDim, fontSize: 11, marginTop: 4 }}>
              Total: {cost.wood}🪵 {cost.clay}🧱 {cost.iron}⛏️ · {stats.pop * count} pop
            </Text>}
          </Card>
        );
      })}
    </ScrollView>
  );
}
