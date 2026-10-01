import { useState } from "react";
import { Text, TextInput, View } from "react-native";
import { useRecallSupport } from "../api/hooks";
import type { VillageView } from "../api/types";
import { Button, Card, ErrorNotice, Heading, Row } from "./ui";
import { colors, spacing, UNIT_NAMES } from "../theme";

export function SupportRecall({ support }: { support: VillageView["supportSent"][number] }) {
  const recall = useRecallSupport();
  const [partial, setPartial] = useState(false);
  const [counts, setCounts] = useState<Record<string, string>>({});
  const units = Object.fromEntries(Object.entries(counts).map(([type, count]) => [type, Number(count)]).filter(([, count]) => Number(count) > 0));
  const valid = Object.keys(units).length > 0 && support.units.every((s) => Number.isInteger(units[s.unitType] ?? 0) && (units[s.unitType] ?? 0) <= s.count);
  return <Card>
    <Heading>Support at {support.village.name} ({support.village.x}|{support.village.y})</Heading>
    {support.units.map((u) => <Row key={u.unitType} style={{ marginBottom: spacing.sm }}>
      <Text style={{ color: colors.text }}>{UNIT_NAMES[u.unitType]}: {u.count}</Text>
      {partial && <TextInput accessibilityLabel={`Recall ${UNIT_NAMES[u.unitType]} (up to ${u.count})`} keyboardType="number-pad" value={counts[u.unitType] ?? ""}
        placeholder="0" placeholderTextColor={colors.textDim} onChangeText={(v) => setCounts((old) => ({ ...old, [u.unitType]: v.replace(/\D/g, "") }))}
        style={{ color: colors.text, backgroundColor: colors.cardAlt, minHeight: 44, width: 90, padding: 8 }} />}
    </Row>)}
    <ErrorNotice error={recall.error} />
    <View style={{ gap: spacing.sm }}>
      <Button title={partial ? "Recall selected troops" : "Recall all troops"} loading={recall.isPending} disabled={partial && !valid} onPress={() => recall.mutate({
        villageId: support.village.id, originVillageId: support.originVillageId, ...(partial ? { units } : {}),
      })} />
      <Button title={partial ? "Select all" : "Choose troop counts"} onPress={() => setPartial(!partial)} />
    </View>
  </Card>;
}
