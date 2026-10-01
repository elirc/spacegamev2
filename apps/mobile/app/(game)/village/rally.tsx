import { useCallback, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { Alert } from "../../../src/lib/alert";
import { router, useFocusEffect } from "expo-router";
import {
  UNITS,
  slowestSpeed,
  totalCarry,
  travelTimeMs,
  type UnitCounts,
  type UnitType,
} from "@warband/shared";
import { api } from "../../../src/api/client";
import { useSendCommand, useVillage } from "../../../src/api/hooks";
import type { MapVillage } from "../../../src/api/types";
import { useGame } from "../../../src/stores/game";
import { formatDuration, useNow } from "../../../src/components/Countdown";
import { Button, Card, DisabledReason, Heading, QueryState, Row } from "../../../src/components/ui";
import { colors, spacing, UNIT_EMOJI, UNIT_NAMES } from "../../../src/theme";

const KINDS = ["ATTACK", "SUPPORT", "SCOUT"] as const;

export default function RallyScreen() {
  const { activeVillageId, rallyPrefill, setRallyPrefill } = useGame();
  const villageQuery = useVillage(activeVillageId);
  const { data: village } = villageQuery;
  const sendCommand = useSendCommand();
  const now = useNow();
  const [checking, setChecking] = useState(false);

  const [kind, setKind] = useState<(typeof KINDS)[number]>(rallyPrefill?.kind ?? "ATTACK");
  const [target, setTarget] = useState<MapVillage | null>(
    rallyPrefill?.targetVillageId
      ? ({
          id: rallyPrefill.targetVillageId,
          name: rallyPrefill.targetName ?? "Target",
          x: rallyPrefill.x ?? 0,
          y: rallyPrefill.y ?? 0,
          relation: rallyPrefill.relation ?? "enemy",
        } as MapVillage)
      : null,
  );
  const [coords, setCoords] = useState({ x: "", y: "" });
  const [units, setUnits] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  // the screen is a hidden tab and stays mounted after first visit, so a new
  // prefill (map "Attack"/"Support", report "Attack again") must be re-applied
  // on focus — the useState initializers above only run once
  useFocusEffect(
    useCallback(() => {
      if (!rallyPrefill?.targetVillageId) return;
      setKind(rallyPrefill.kind ?? "ATTACK");
      setTarget({
        id: rallyPrefill.targetVillageId,
        name: rallyPrefill.targetName ?? "Target",
        x: rallyPrefill.x ?? 0,
        y: rallyPrefill.y ?? 0,
        relation: rallyPrefill.relation ?? "enemy",
      } as MapVillage);
      setError(null);
    }, [rallyPrefill]),
  );

  const unitCounts: UnitCounts = useMemo(() => {
    const out: UnitCounts = {};
    for (const [t, v] of Object.entries(units)) {
      const n = parseInt(v, 10) || 0;
      if (n <= 0) continue;
      // mirror the input-disabling rules: counts typed under another kind must
      // not ride along in the payload
      if (kind === "SCOUT" && t !== "SCOUT") continue;
      if ((UNITS[t as UnitType]?.isNoble ?? false) && kind !== "ATTACK") continue;
      out[t as UnitType] = n;
    }
    return out;
  }, [units, kind]);

  const lookupCoords = async () => {
    const x = parseInt(coords.x, 10);
    const y = parseInt(coords.y, 10);
    if (Number.isNaN(x) || Number.isNaN(y)) return;
    setError(null);
    try {
      const res = await api<{ villages: MapVillage[] }>(`/map?x=${x}&y=${y}&radius=1`);
      const exact = res.villages.find((v) => v.x === x && v.y === y);
      if (!exact) setError("No village at those coordinates");
      else setTarget(exact);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Lookup failed");
    }
  };

  if (!village) return <QueryState query={villageQuery} label="Loading rally point…" />;

  const garrison: Record<string, number> = {};
  for (const u of village.units) {
    if (!u.supportFromVillageId) garrison[u.unitType] = (garrison[u.unitType] ?? 0) + u.count;
  }

  // Live-computed with the SAME shared formulas the server uses (Doc 04 §3.3)
  const speed = slowestSpeed(unitCounts);
  const travelMs =
    target && speed > 0
      ? travelTimeMs({ x: village.x, y: village.y }, { x: target.x, y: target.y }, speed, village.worldSpeed)
      : 0;
  const arrival = travelMs > 0 ? new Date(now + travelMs) : null;
  const carry = totalCarry(unitCounts);
  const hasUnits = Object.keys(unitCounts).length > 0;
  const nobleSelected = (unitCounts.NOBLE ?? 0) > 0;

  const doSend = () => {
    if (!target) return;
    sendCommand.mutate(
      { originVillageId: village.id, targetVillageId: target.id, kind, units: unitCounts },
      {
        onSuccess: () => {
          setRallyPrefill(null);
          setUnits({});
          setTarget(null);
          router.back();
        },
        onError: (err) => setError(err instanceof Error ? err.message : "Failed to send"),
      },
    );
  };

  const confirmAndSend = async () => {
    if (!target) return;
    setChecking(true);
    setError(null);
    let current: MapVillage | undefined;
    try {
      const view = await api<{ villages: MapVillage[] }>(`/map?x=${target.x}&y=${target.y}&radius=1`);
      current = view.villages.find((v) => v.id === target.id);
      if (!current) throw new Error("Target no longer exists. Select it again on the map.");
      setTarget(current);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not verify target");
      return;
    } finally { setChecking(false); }
    const warnings: string[] = [];
    // attacking alliance members needs a confirmation (Doc 03 §5 / Doc 04 §3.3)
    if (kind === "ATTACK" && current.relation === "alliance") {
      warnings.push(`${current.name} belongs to YOUR alliance.`);
    }
    // night-owl nudge (Doc 04 §3.3): arrival between 23:00–07:00 local
    if (arrival) {
      const h = arrival.getHours();
      if (h >= 23 || h < 7) warnings.push(`This lands at ${arrival.toLocaleTimeString()} — will you be awake?`);
    }
    if (warnings.length > 0) {
      Alert.alert("Are you sure?", warnings.join("\n\n"), [
        { text: "Cancel", style: "cancel" },
        { text: "Send anyway", style: "destructive", onPress: doSend },
      ]);
    } else {
      doSend();
    }
  };

  return (
    <ScrollView contentContainerStyle={{ padding: spacing.md }}>
      <Heading>🚩 Rally point — {village.name}</Heading>

      {/* Kind selector; nobles only under ATTACK (Doc 04 §3.3) */}
      <View style={{ flexDirection: "row", gap: spacing.sm, marginBottom: spacing.md }}>
        {KINDS.map((k) => (
          <Pressable
            key={k}
            onPress={() => setKind(k)}
            style={{
              flex: 1,
              backgroundColor: kind === k ? colors.blue : colors.card,
              borderRadius: 8,
              paddingVertical: 8,
              alignItems: "center",
            }}
          >
            <Text style={{ color: colors.text, fontWeight: "600" }}>
              {k === "ATTACK" ? "⚔️" : k === "SUPPORT" ? "🛡️" : "🕵️"} {k}
            </Text>
          </Pressable>
        ))}
      </View>

      <Card>
        <Heading>Target</Heading>
        {target ? (
          <Row>
            <Text style={{ color: colors.text }}>
              {target.name} ({target.x}|{target.y}){" "}
              {target.relation === "barbarian" ? "· barbarian" : target.ownerName ? `· ${target.ownerName}` : ""}
            </Text>
            <Pressable onPress={() => setTarget(null)}>
              <Text style={{ color: colors.red }}>change</Text>
            </Pressable>
          </Row>
        ) : (
          <Row style={{ gap: spacing.sm }}>
            <TextInput
              style={{ backgroundColor: colors.cardAlt, color: colors.text, borderRadius: 6, padding: 8, flex: 1, textAlign: "center" }}
              keyboardType="number-pad"
              accessibilityLabel="Target x coordinate"
              placeholder="x"
              placeholderTextColor={colors.textDim}
              value={coords.x}
              onChangeText={(t) => setCoords((c) => ({ ...c, x: t }))}
            />
            <TextInput
              style={{ backgroundColor: colors.cardAlt, color: colors.text, borderRadius: 6, padding: 8, flex: 1, textAlign: "center" }}
              keyboardType="number-pad"
              accessibilityLabel="Target y coordinate"
              placeholder="y"
              placeholderTextColor={colors.textDim}
              value={coords.y}
              onChangeText={(t) => setCoords((c) => ({ ...c, y: t }))}
            />
            <Button title="Find" onPress={() => void lookupCoords()} />
          </Row>
        )}
      </Card>

      <Card>
        <Heading>Troops</Heading>
        {Object.keys(garrison).length === 0 && (
          <Text style={{ color: colors.textDim }}>No troops at home.</Text>
        )}
        {Object.entries(garrison).map(([type, available]) => {
          const isNoble = UNITS[type as UnitType]?.isNoble ?? false;
          const disabled = kind === "SCOUT" ? type !== "SCOUT" : isNoble && kind !== "ATTACK";
          return (
            <Row key={type} style={{ marginBottom: spacing.sm, opacity: disabled ? 0.4 : 1 }}>
              <Text style={{ color: colors.text, flex: 1 }}>
                {UNIT_EMOJI[type]} {UNIT_NAMES[type]} ({available})
              </Text>
              <TextInput
                style={{ backgroundColor: colors.cardAlt, color: colors.text, borderRadius: 6, width: 64, padding: 6, textAlign: "center" }}
                keyboardType="number-pad"
                accessibilityLabel={`${UNIT_NAMES[type]} to send, up to ${available}`}
                editable={!disabled}
                placeholder="0"
                placeholderTextColor={colors.textDim}
                value={units[type] ?? ""}
                onChangeText={(t) => setUnits((u) => ({ ...u, [type]: t }))}
              />
              <Pressable
                disabled={disabled}
                onPress={() => setUnits((u) => ({ ...u, [type]: String(available) }))}
                style={{ marginLeft: spacing.sm }}
              >
                <Text style={{ color: disabled ? colors.textDim : colors.blue, fontSize: 12 }}>max</Text>
              </Pressable>
            </Row>
          );
        })}
        {nobleSelected && kind === "ATTACK" && (
          <DisabledReason reason="👑 A winning noble hit lowers loyalty by 20–35. At ≤0 the village is yours." />
        )}
      </Card>

      {hasUnits && target && (
        <Card>
          <Row style={{ marginBottom: 4 }}>
            <Text style={{ color: colors.textDim }}>Slowest unit</Text>
            <Text style={{ color: colors.text }}>{speed} min/tile</Text>
          </Row>
          <Row style={{ marginBottom: 4 }}>
            <Text style={{ color: colors.textDim }}>Travel time</Text>
            <Text style={{ color: colors.text }}>{formatDuration(travelMs)}</Text>
          </Row>
          <Row style={{ marginBottom: 4 }}>
            <Text style={{ color: colors.textDim }}>Arrival</Text>
            <Text style={{ color: colors.text }}>{arrival?.toLocaleTimeString()}</Text>
          </Row>
          <Row>
            <Text style={{ color: colors.textDim }}>Carry capacity</Text>
            <Text style={{ color: colors.text }}>{carry} 🎒</Text>
          </Row>
        </Card>
      )}

      {error ? <Text style={{ color: colors.red, marginBottom: spacing.sm }}>{error}</Text> : null}
      <Button
        title={`Send ${kind.toLowerCase()}`}
        disabled={!target || !hasUnits}
        loading={sendCommand.isPending || checking}
        onPress={() => void confirmAndSend()}
      />
      {!target && <DisabledReason reason="Pick a target first (map tile or coordinates)" />}
    </ScrollView>
  );
}
