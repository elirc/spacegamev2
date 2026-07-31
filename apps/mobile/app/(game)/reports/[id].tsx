import { useEffect } from "react";
import { ScrollView, Text, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useMarkReportRead, useReport } from "../../../src/api/hooks";
import { useGame } from "../../../src/stores/game";
import { Button, Card, Heading, Row } from "../../../src/components/ui";
import { colors, spacing, UNIT_EMOJI, UNIT_NAMES } from "../../../src/theme";

type Units = Record<string, number>;

function UnitTable({ label, sent, losses, survivors }: {
  label: string;
  sent?: Units;
  losses?: Units;
  survivors?: Units;
}) {
  const types = Object.keys(sent ?? losses ?? {});
  if (types.length === 0) return null;
  return (
    <Card>
      <Heading>{label}</Heading>
      <Row style={{ marginBottom: 4 }}>
        <Text style={{ color: colors.textDim, flex: 2, fontSize: 12 }}>Unit</Text>
        <Text style={{ color: colors.textDim, flex: 1, fontSize: 12, textAlign: "right" }}>Sent</Text>
        <Text style={{ color: colors.textDim, flex: 1, fontSize: 12, textAlign: "right" }}>Lost</Text>
        <Text style={{ color: colors.textDim, flex: 1, fontSize: 12, textAlign: "right" }}>Left</Text>
      </Row>
      {types.map((t) => (
        <Row key={t} style={{ marginBottom: 2 }}>
          <Text style={{ color: colors.text, flex: 2, fontSize: 13 }}>
            {UNIT_EMOJI[t]} {UNIT_NAMES[t] ?? t}
          </Text>
          <Text style={{ color: colors.text, flex: 1, textAlign: "right", fontSize: 13 }}>
            {sent?.[t] ?? "?"}
          </Text>
          <Text style={{ color: colors.red, flex: 1, textAlign: "right", fontSize: 13 }}>
            {losses?.[t] ?? "?"}
          </Text>
          <Text style={{ color: colors.green, flex: 1, textAlign: "right", fontSize: 13 }}>
            {survivors?.[t] ?? "?"}
          </Text>
        </Row>
      ))}
    </Card>
  );
}

export default function ReportDetail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { data: report } = useReport(id ?? null);
  const markRead = useMarkReportRead();
  const { setRallyPrefill } = useGame();

  useEffect(() => {
    if (report && !report.read) markRead.mutate(report.id);
    // deps intentionally narrowed to report id — marking read must fire once
    // per report, not on every markRead identity change
  }, [report?.id]);

  if (!report) return null;
  const p = report.payload as Record<string, never> & {
    attackerWon?: boolean;
    luck?: number;
    wallLevel?: number;
    loyalty?: { hit: number; after: number; captured: boolean } | number | null;
    loot?: { wood: number; clay: number; iron: number };
    attacker?: { sent?: Units; losses?: Units; survivors?: Units };
    defender?: { sent?: Units; losses?: Units; survivors?: Units };
    attackerName?: string;
    defenderName?: string;
    target?: { id: string; name: string; x: number; y: number };
    resources?: { wood: number; clay: number; iron: number };
    buildings?: Record<string, number>;
    units?: Units;
    body?: string;
    title?: string;
    barbarians?: Array<{ name: string; x: number; y: number; points: number }>;
  };

  const attackAgain = () => {
    if (!p.target) return;
    setRallyPrefill({
      targetVillageId: p.target.id,
      targetName: p.target.name,
      x: p.target.x,
      y: p.target.y,
      kind: "ATTACK",
    });
    router.push("/(game)/village/rally");
  };

  return (
    <ScrollView contentContainerStyle={{ padding: spacing.md }}>
      <Heading>
        {report.type === "BATTLE"
          ? `${p.attackerName} ⚔️ ${p.defenderName} — ${p.target?.name} (${p.target?.x}|${p.target?.y})`
          : (p.title ?? report.type)}
      </Heading>
      <Text style={{ color: colors.textDim, marginBottom: spacing.md, fontSize: 12 }}>
        {new Date(report.createdAt).toLocaleString()} · data ages — scout again for fresh intel
      </Text>

      {report.type === "BATTLE" && (
        <>
          <Card style={{ borderColor: p.attackerWon ? colors.green : colors.red }}>
            <Text style={{ color: p.attackerWon ? colors.green : colors.red, fontWeight: "800" }}>
              {p.attackerWon ? "Attacker victory" : "Defender victory"}
            </Text>
            <Text style={{ color: colors.textDim, fontSize: 12 }}>
              Luck: {((p.luck ?? 0) * 100).toFixed(1)}% · Wall level {p.wallLevel}
            </Text>
            {typeof p.loyalty === "object" && p.loyalty && (
              <Text style={{ color: colors.amber, marginTop: 4, fontWeight: "600" }}>
                👑 Loyalty −{p.loyalty.hit} → {p.loyalty.after}
                {p.loyalty.captured ? " — VILLAGE CAPTURED" : ""}
              </Text>
            )}
          </Card>
          <UnitTable label={`Attacker — ${p.attackerName}`} {...(p.attacker ?? {})} />
          <UnitTable label={`Defender — ${p.defenderName}`} {...(p.defender ?? {})} />
          {p.loot && (p.loot.wood + p.loot.clay + p.loot.iron > 0) && (
            <Card>
              <Heading>🎒 Loot</Heading>
              <Text style={{ color: colors.text }}>
                🪵 {p.loot.wood} · 🧱 {p.loot.clay} · ⛏️ {p.loot.iron}
              </Text>
            </Card>
          )}
          {p.target && <Button title="⚔️ Attack again" onPress={attackAgain} />}
        </>
      )}

      {report.type === "SCOUT" && p.resources && (
        <>
          <Card>
            <Heading>Resources seen</Heading>
            <Text style={{ color: colors.text }}>
              🪵 {p.resources.wood} · 🧱 {p.resources.clay} · ⛏️ {p.resources.iron}
            </Text>
            <Text style={{ color: colors.amber, marginTop: 4 }}>
              Loyalty: {typeof p.loyalty === "number" ? p.loyalty : "?"}
            </Text>
          </Card>
          {p.units && Object.keys(p.units).length > 0 && (
            <Card>
              <Heading>Units seen</Heading>
              {Object.entries(p.units).map(([t, c]) => (
                <Row key={t}>
                  <Text style={{ color: colors.text }}>{UNIT_EMOJI[t]} {UNIT_NAMES[t] ?? t}</Text>
                  <Text style={{ color: colors.text }}>{c}</Text>
                </Row>
              ))}
            </Card>
          )}
          {p.buildings && (
            <Card>
              <Heading>Buildings</Heading>
              {Object.entries(p.buildings)
                .filter(([, lvl]) => lvl > 0)
                .map(([t, lvl]) => (
                  <Row key={t}>
                    <Text style={{ color: colors.text }}>{t}</Text>
                    <Text style={{ color: colors.text }}>Lv {lvl}</Text>
                  </Row>
                ))}
            </Card>
          )}
          {p.target && <Button title="⚔️ Attack" onPress={attackAgain} />}
        </>
      )}

      {p.barbarians && (
        <Card>
          <Heading>Rich barbarian villages</Heading>
          {p.barbarians.map((b, i) => (
            <Text key={i} style={{ color: colors.text }}>
              {b.name} ({b.x}|{b.y}) — {b.points} points
            </Text>
          ))}
        </Card>
      )}

      {p.body && (
        <Card>
          <Text style={{ color: colors.text, lineHeight: 20 }}>{p.body}</Text>
        </Card>
      )}

      <View style={{ marginTop: spacing.sm }}>
        <Button title="← Back to reports" onPress={() => router.back()} />
      </View>
    </ScrollView>
  );
}
