import { useEffect, useRef } from "react";
import { Redirect, router, Tabs } from "expo-router";
import * as Notifications from "expo-notifications";
import { Platform, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useSession } from "../../src/stores/session";
import { useGame } from "../../src/stores/game";
import { useVillages, useSwitchWorld } from "../../src/api/hooks";
import { NetworkFeedback } from "../../src/components/NetworkFeedback";
import { registerForPush } from "../../src/notifications/push";
import { ResourceBar } from "../../src/components/ResourceBar";
import { IncomingBanner } from "../../src/components/IncomingBanner";
import { colors } from "../../src/theme";

const icon = (emoji: string) => ({ color }: { color: string }) => (
  <Text style={{ fontSize: 20, color }}>{emoji}</Text>
);

export default function GameLayout() {
  const insets = useSafeAreaInsets();
  const { accessToken, hydrated } = useSession();
  const { activeVillageId, setActiveVillage } = useGame();
  const { data } = useVillages();
  const switchWorld = useSwitchWorld();

  // pick the first village as active on load, and repair the selection when the
  // current id is no longer ours (world switch, village conquered)
  useEffect(() => {
    if (!data?.villages?.length) return;
    if (!activeVillageId || !data.villages.some((v) => v.id === activeVillageId)) {
      setActiveVillage(data.villages[0].id);
    }
  }, [activeVillageId, data, setActiveVillage]);

  useEffect(() => {
    if (accessToken) void registerForPush();
  }, [accessToken]);

  // Notification tap routing — server data payloads (workers/handlers.ts,
  // routes/alliances.ts): {screen:"report",reportId} | {screen:"reports"} |
  // {screen:"alliance"} | {screen:"village",villageId}
  const handledNotificationId = useRef<string | null>(null);
  useEffect(() => {
    if (!accessToken || Platform.OS === "web") return;
    const route = async (response: Notifications.NotificationResponse | null) => {
      if (!response) return;
      const id = response.notification.request.identifier;
      if (handledNotificationId.current === id) return; // cold-start + listener overlap
      handledNotificationId.current = id;
      const data = response.notification.request.content.data as
        | { screen?: string; reportId?: string; villageId?: string; worldId?: string }
        | null;
      if (data?.worldId && data.worldId !== useSession.getState().worldId) {
        try { await switchWorld.mutateAsync(data.worldId); }
        catch { return; }
      }
      switch (data?.screen) {
        case "report":
          if (data.reportId) {
            router.push({ pathname: "/(game)/reports/[id]", params: { id: data.reportId } });
          }
          break;
        case "reports":
          router.push("/(game)/reports");
          break;
        case "alliance":
          router.push("/(game)/alliance");
          break;
        case "village":
          if (data.villageId) setActiveVillage(data.villageId);
          router.push("/(game)");
          break;
      }
    };
    // cold start: the app was launched by tapping a notification
    void Notifications.getLastNotificationResponseAsync().then(route).catch(() => undefined);
    const sub = Notifications.addNotificationResponseReceivedListener((r) => void route(r));
    return () => sub.remove();
  }, [accessToken, setActiveVillage]);

  if (hydrated && !accessToken) return <Redirect href="/(auth)/login" />;

  return (
    <View style={{ flex: 1, width: "100%", maxWidth: 1100, alignSelf: "center", backgroundColor: colors.bg, paddingTop: insets.top }}>
      <IncomingBanner />
      <ResourceBar />
      <NetworkFeedback />
      <Tabs
        screenOptions={{
          headerShown: false,
          sceneStyle: { backgroundColor: colors.bg },
          tabBarStyle: { backgroundColor: colors.card, borderTopColor: colors.border,
            height: 64 + insets.bottom, paddingTop: 4, paddingBottom: Math.max(8, insets.bottom) },
          tabBarLabelStyle: { fontSize: 11, lineHeight: 16 },
          tabBarActiveTintColor: colors.blue,
          tabBarInactiveTintColor: colors.textDim,
        }}
      >
        <Tabs.Screen name="index" options={{ title: "Village", tabBarIcon: icon("🏠") }} />
        <Tabs.Screen name="map" options={{ title: "Map", tabBarIcon: icon("🗺️") }} />
        <Tabs.Screen name="reports/index" options={{ title: "Reports", tabBarIcon: icon("📜") }} />
        <Tabs.Screen name="alliance" options={{ title: "Alliance", tabBarIcon: icon("🛡️") }} />
        <Tabs.Screen name="compete" options={{ title: "Compete", tabBarIcon: icon("🏆") }} />
        <Tabs.Screen name="profile" options={{ title: "Profile", tabBarIcon: icon("👤") }} />
        <Tabs.Screen name="reports/[id]" options={{ href: null }} />
        <Tabs.Screen name="village/buildings" options={{ href: null }} />
        <Tabs.Screen name="village/barracks" options={{ href: null }} />
        <Tabs.Screen name="village/rally" options={{ href: null }} />
        <Tabs.Screen name="village/market" options={{ href: null }} />
        <Tabs.Screen name="guide" options={{ href: null }} />
      </Tabs>
    </View>
  );
}
