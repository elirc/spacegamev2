import { useState } from "react";
import { ScrollView, Switch, Text, TextInput, View } from "react-native";
import { Alert } from "../../src/lib/alert";
import { router } from "expo-router";
import { COIN_COST } from "@warband/shared";
import {
  useJoinWorld,
  useMe,
  useMintCoin,
  usePlayerProfile,
  useShareAttacks,
  useSwitchWorld,
  useVillage,
  useWorlds,
} from "../../src/api/hooks";
import { api } from "../../src/api/client";
import { useSession } from "../../src/stores/session";
import { useGame } from "../../src/stores/game";
import { Countdown } from "../../src/components/Countdown";
import { Button, Card, ErrorNotice, Heading, QueryState, Row } from "../../src/components/ui";
import { colors, spacing } from "../../src/theme";

export default function ProfileScreen() {
  const meQuery = useMe();
  const { data: me } = meQuery;
  const { activeVillageId } = useGame();
  const { data: village } = useVillage(activeVillageId);
  const { data: profile } = usePlayerProfile(me?.id ?? null);
  const { data: worldsData } = useWorlds();
  const joinWorld = useJoinWorld();
  const switchWorld = useSwitchWorld();
  const shareAttacks = useShareAttacks();
  const mintCoin = useMintCoin(activeVillageId);
  const logout = useSession((s) => s.logout);
  const [joinName, setJoinName] = useState("");

  if (!me) return <QueryState query={meQuery} label="Loading profile…" />;
  const hasAcademy = (village?.buildings.ACADEMY ?? 0) >= 1;
  const worlds = worldsData?.worlds ?? [];

  const confirmDelete = () =>
    Alert.alert(
      "Delete account?",
      "This is permanent. Your villages become barbarian villages and your account is closed.",
      [
        { text: "Keep playing", style: "cancel" },
        {
          text: "Delete forever",
          style: "destructive",
          onPress: async () => {
            try {
              await api("/account", { method: "DELETE" });
              await logout();
              router.replace("/(auth)/login");
            } catch (err) {
              Alert.alert(
                "Deletion failed",
                err instanceof Error ? err.message : "Please try again later.",
              );
            }
          },
        },
      ],
    );

  return (
    <ScrollView contentContainerStyle={{ padding: spacing.md }}>
      <Card>
        <Heading>👤 {me.name}</Heading>
        <Text style={{ color: colors.textDim }}>
          {me.points} points · {me.villages.length} village{me.villages.length === 1 ? "" : "s"}
          {me.alliance ? ` · [${me.alliance.tag}]` : ""} · {me.world.name} ({me.world.speed}x)
        </Text>
        {me.isProtected && (
          <Row style={{ marginTop: spacing.sm }}>
            <Text style={{ color: colors.green }}>🛡️ Beginner protection</Text>
            <Countdown to={me.protectionUntil} />
          </Row>
        )}
        {(profile?.badges.length ?? 0) > 0 && (
          <View style={{ marginTop: spacing.sm }}>
            {profile!.badges.map((b, i) => (
              <Text key={i} style={{ color: colors.amber, fontSize: 13 }}>
                {b.label}
              </Text>
            ))}
          </View>
        )}
      </Card>

      <Card>
        <Heading>👑 Conquest</Heading>
        <ErrorNotice error={mintCoin.error} />
        <Row style={{ marginBottom: 4 }}>
          <Text style={{ color: colors.textDim }}>Gold coins minted</Text>
          <Text style={{ color: colors.text }}>{me.coinsMinted}</Text>
        </Row>
        <Row style={{ marginBottom: spacing.sm }}>
          <Text style={{ color: colors.textDim }}>Living nobles</Text>
          <Text style={{ color: colors.text }}>
            {me.livingNobles}/{me.coinsMinted}
          </Text>
        </Row>
        <Button
          title={`Mint coin (🪵${COIN_COST.wood} 🧱${COIN_COST.clay} ⛏️${COIN_COST.iron})`}
          disabled={!hasAcademy}
          loading={mintCoin.isPending}
          onPress={() => mintCoin.mutate()}
        />
        {!hasAcademy && (
          <Text style={{ color: colors.textDim, fontSize: 11, marginTop: 4 }}>
            Requires an Academy (HQ 20 + Barracks 15) in the active village
          </Text>
        )}
      </Card>

      <Card>
        <Heading>🌍 Worlds</Heading>
        <ErrorNotice error={joinWorld.error ?? switchWorld.error} />
        {worlds.map((w) => (
          <Row key={w.id} style={{ marginBottom: spacing.sm }}>
            <View style={{ flex: 1 }}>
              <Text style={{ color: w.active ? colors.blue : colors.text, fontWeight: "600" }}>
                {w.name} {w.active ? "· playing here" : ""}
              </Text>
              <Text style={{ color: colors.textDim, fontSize: 11 }}>
                {w.speed}x speed · {w.size}×{w.size} · {w.players} players · {w.status}
              </Text>
            </View>
            {!w.active && w.joined && (
              <Button
                title="Switch"
                loading={switchWorld.isPending}
                onPress={() => switchWorld.mutate(w.id)}
              />
            )}
            {!w.joined && w.status === "OPEN" && <Button title={`Join ${w.name}`} disabled={joinName.trim().length < 3} loading={joinWorld.isPending}
              onPress={() => joinWorld.mutate({ worldId: w.id, playerName: joinName.trim() })} />}
          </Row>
        ))}
        {worlds.some((w) => !w.joined && w.status === "OPEN") && (
          <View style={{ marginTop: spacing.sm }}>
            <Text style={{ color: colors.textDim, fontSize: 12, marginBottom: 4 }}>
              Join a new world (fresh village, fresh start):
            </Text>
            <Row style={{ gap: spacing.sm }}>
              <TextInput
                accessibilityLabel="Commander name for the selected new world"
                style={{
                  backgroundColor: colors.cardAlt,
                  color: colors.text,
                  borderRadius: 6,
                  padding: 8,
                  flex: 1,
                }}
                placeholder="Commander name in that world"
                placeholderTextColor={colors.textDim}
                value={joinName}
                onChangeText={setJoinName}
              />
            </Row>
          </View>
        )}
      </Card>

      <Card>
        <Row>
          <View style={{ flex: 1 }}>
            <Text style={{ color: colors.text, fontWeight: "600" }}>Share incoming attacks</Text>
            <Text style={{ color: colors.textDim, fontSize: 11 }}>
              Attacks on you appear in your alliance war room
            </Text>
          </View>
          <Switch
            accessibilityLabel="Share incoming attacks with your alliance"
            disabled={shareAttacks.isPending}
            value={me.shareIncomingAttacks}
            onValueChange={(v) => shareAttacks.mutate(v)}
            trackColor={{ true: colors.blue, false: colors.border }}
          />
        </Row>
      </Card>

      <Button
        title="Log out"
        onPress={async () => {
          await logout();
          router.replace("/(auth)/login");
        }}
      />
      <View style={{ marginTop: spacing.md }}><Button title="Warband field guide" onPress={() => router.push("/(game)/guide")} /></View>
      <View style={{ marginTop: spacing.md }}>
        <Button title="Delete account" danger onPress={confirmDelete} />
      </View>
    </ScrollView>
  );
}
