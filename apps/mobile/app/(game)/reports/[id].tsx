import { useEffect } from "react";
import { ScrollView, Text, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useMarkReportRead, useReport } from "../../../src/api/hooks";
import { useGame } from "../../../src/stores/game";
import { Button, Card, Heading, QueryState, Row } from "../../../src/components/ui";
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
  const query = useReport(id ?? null);
  const { data: report } = query;
  const markRead = useMarkReportRead();
  const { setRallyPrefill } = useGame();

  useEffect(() => {
    if (report && !report.read) markRead.mutate(report.id);
    // deps intentionally narrowed to report id — marking read must fire once
    // per report, not on every markRead identity change
  }, [report?.id]);

  if (!report) return <QueryState query={query} label="Loading report…" />;
  const p = report.payload as Record<string, never> & {
    attackerWon?: boolean;
    perspective?: string;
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
    // SUPPORT (workers/handlers.ts): support-arrived / support-received / support-losses
    // SCOUT defender side (workers/handlers.ts): kind "scouted" with by/origin/target
    kind?: string;
    from?: string;
    origin?: { id: string; name: string; x: number; y: number };
    losses?: Units;
    // CONQUEST: village-lost
    village?: { id: string; name: string; x: number; y: number };
    by?: string | null;
    // TRADE: delivery
    to?: string;
    wood?: number;
    clay?: number;
    iron?: number;
    lostToCapacity?: { wood: number; clay: number; iron: number };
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
          : (p.title ??
            {
              SCOUT: "🔭 Scout report",
              SUPPORT: "🛡️ Support report",
              CONQUEST: "👑 Conquest",
              TRADE: "⚖️ Trade delivery",
            }[report.type] ??
            report.type)}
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
          {p.target && p.perspective === "attacker" && <Button title="⚔️ Attack again" onPress={attackAgain} />}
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

      {report.type === "SCOUT" && p.kind === "scouted" && (
        <Card style={{ borderColor: colors.amber }}>
          <Text style={{ color: colors.amber, fontWeight: "800" }}>You were scouted</Text>
          <Text style={{ color: colors.text, marginTop: 4 }}>
            🔭 {p.by ?? "An unknown enemy"} scouted{" "}
            {p.target ? `${p.target.name} (${p.target.x}|${p.target.y})` : "your village"}
            {p.origin ? ` from ${p.origin.name} (${p.origin.x}|${p.origin.y})` : ""}.
          </Text>
        </Card>
      )}

      {report.type === "SUPPORT" && (
        <>
          <Card>
            {p.kind === "support-arrived" && p.target && (
              <Text style={{ color: colors.text }}>
                🛡️ Your support arrived at {p.target.name} ({p.target.x}|{p.target.y}) and joined
                the garrison.
              </Text>
            )}
            {p.kind === "support-received" && (
              <Text style={{ color: colors.text }}>
                🛡️ {p.from ?? "An ally"} sent support
                {p.origin ? ` from ${p.origin.name} (${p.origin.x}|${p.origin.y})` : ""}.
              </Text>
            )}
            {p.kind === "support-losses" && p.target && (
              <Text style={{ color: colors.text }}>
                ⚔️ Your support in {p.target.name} ({p.target.x}|{p.target.y}) was attacked —{" "}
                <Text style={{ color: p.attackerWon ? colors.red : colors.green, fontWeight: "700" }}>
                  {p.attackerWon ? "the defense fell" : "the defense held"}
                </Text>
                .
              </Text>
            )}
          </Card>
          {p.units && Object.keys(p.units).length > 0 && (
            <Card>
              <Heading>Units</Heading>
              {Object.entries(p.units).map(([t, c]) => (
                <Row key={t}>
                  <Text style={{ color: colors.text }}>{UNIT_EMOJI[t]} {UNIT_NAMES[t] ?? t}</Text>
                  <Text style={{ color: colors.text }}>{c}</Text>
                </Row>
              ))}
            </Card>
          )}
          {p.losses && Object.keys(p.losses).length > 0 && (
            <Card>
              <Heading>Losses</Heading>
              {Object.entries(p.losses).map(([t, c]) => (
                <Row key={t}>
                  <Text style={{ color: colors.text }}>{UNIT_EMOJI[t]} {UNIT_NAMES[t] ?? t}</Text>
                  <Text style={{ color: colors.red }}>−{c}</Text>
                </Row>
              ))}
            </Card>
          )}
        </>
      )}

      {report.type === "CONQUEST" && p.village && (
        <Card style={{ borderColor: colors.red }}>
          <Text style={{ color: colors.red, fontWeight: "800" }}>Village lost</Text>
          <Text style={{ color: colors.text, marginTop: 4 }}>
            {p.village.name} ({p.village.x}|{p.village.y}) was captured by{" "}
            {p.by ?? "an unknown enemy"}.
          </Text>
        </Card>
      )}

      {report.type === "TRADE" && (
        <Card>
          <Heading>📦 Delivery</Heading>
          <Text style={{ color: colors.textDim, fontSize: 12, marginBottom: 4 }}>
            {p.from} → {p.to}
          </Text>
          <Text style={{ color: colors.text }}>
            🪵 {p.wood ?? 0} · 🧱 {p.clay ?? 0} · ⛏️ {p.iron ?? 0}
          </Text>
          {p.lostToCapacity && (
            <Text style={{ color: colors.amber, marginTop: 4, fontSize: 12 }}>
              Lost to full warehouse: 🪵 {p.lostToCapacity.wood} · 🧱 {p.lostToCapacity.clay} · ⛏️{" "}
              {p.lostToCapacity.iron}
            </Text>
          )}
        </Card>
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
