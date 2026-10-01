import { FlatList, Pressable, Text, View } from "react-native";
import { router } from "expo-router";
import { useReports } from "../../../src/api/hooks";
import type { ReportRow } from "../../../src/api/types";
import { EmptyState, QueryState } from "../../../src/components/ui";
import { colors, spacing } from "../../../src/theme";

const typeIcon: Record<string, string> = {
  BATTLE: "⚔️",
  SCOUT: "🕵️",
  SUPPORT: "🛡️",
  CONQUEST: "👑",
  SYSTEM: "📯",
  TRADE: "⚖️",
};

const resultStrip = (r: ReportRow): string => {
  const p = r.payload as { attackerWon?: boolean; perspective?: string; kind?: string };
  if (r.type === "BATTLE") {
    const won = p.perspective === "attacker" ? p.attackerWon : !p.attackerWon;
    return won ? colors.green : colors.red;
  }
  if (r.type === "CONQUEST") return p.kind === "village-lost" ? colors.red : colors.green;
  return colors.border;
};

const title = (r: ReportRow): string => {
  const p = r.payload as Record<string, unknown>;
  switch (r.type) {
    case "BATTLE": {
      const target = p.target as { name?: string } | undefined;
      return p.perspective === "attacker"
        ? `Attack on ${target?.name ?? "?"}`
        : `Defended ${target?.name ?? "?"}`;
    }
    case "SCOUT":
      return p.kind === "scouted" ? `You were scouted by ${p.by}` : `Scout report: ${(p.target as { name?: string })?.name}`;
    case "SUPPORT":
      return p.kind === "support-losses" ? "Your support fought" : "Support movement";
    case "CONQUEST":
      return p.kind === "village-lost" ? "❗ Village lost!" : "Village conquered!";
    default:
      return (p.title as string) ?? (p.kind as string) ?? "Report";
  }
};

export default function ReportsScreen() {
  const query = useReports();
  const { data, fetchNextPage, hasNextPage } = query;
  const reports = data?.pages.flatMap((p) => p.reports) ?? [];
  if (!data) return <QueryState query={query} label="Loading reports…" />;

  return (
    <FlatList
      data={reports}
      keyExtractor={(r) => r.id}
      contentContainerStyle={{ padding: spacing.md }}
      onEndReached={() => hasNextPage && !query.isFetchingNextPage && void fetchNextPage()}
      refreshing={query.isRefetching}
      onRefresh={() => void query.refetch()}
      ListEmptyComponent={
        <EmptyState title="No reports yet" body="Scout a barbarian village to earn your first report." />
      }
      renderItem={({ item }) => (
        <Pressable
          onPress={() => router.push(`/(game)/reports/${item.id}`)}
          style={{
            flexDirection: "row",
            backgroundColor: colors.parchment,
            borderRadius: 8,
            marginBottom: spacing.sm,
            overflow: "hidden",
          }}
        >
          <View style={{ width: 4, backgroundColor: resultStrip(item) }} />
          <View style={{ padding: spacing.md, flex: 1, flexDirection: "row", alignItems: "center" }}>
            <Text style={{ fontSize: 18, marginRight: spacing.sm }}>{typeIcon[item.type] ?? "📄"}</Text>
            <View style={{ flex: 1 }}>
              <Text style={{ color: colors.text, fontWeight: item.read ? "400" : "700" }}>
                {title(item)}
              </Text>
              <Text style={{ color: colors.textDim, fontSize: 11 }}>
                {new Date(item.createdAt).toLocaleString()}
              </Text>
            </View>
            {!item.read && (
              <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.blue }} />
            )}
          </View>
        </Pressable>
      )}
    />
  );
}
