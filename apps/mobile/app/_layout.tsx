import { useEffect, useMemo } from "react";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { AppState, type AppStateStatus, Platform, View } from "react-native";
import { useSession } from "../src/stores/session";
import { useGame } from "../src/stores/game";
import { connectSocket, disconnectSocket } from "../src/socket";
import { colors } from "../src/theme";


// TanStack Query refetch-on-focus for React Native
function onAppStateChange(status: AppStateStatus) {
  if (Platform.OS !== "web") focusManager.setFocused(status === "active");
}

export default function RootLayout() {
  const { hydrate, hydrated, accessToken, generation, worldId } = useSession();
  // Distinct caches and observers for each account/world context.
  const queryClient = useMemo(() => new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: true } } }), [generation, worldId]);
  useEffect(() => {
    disconnectSocket();
    if (accessToken) connectSocket(queryClient);
    return () => { disconnectSocket(); queryClient.clear(); };
  }, [queryClient]);

  useEffect(() => {
    void hydrate();
    const sub = AppState.addEventListener("change", onAppStateChange);
    return () => sub.remove();
  }, [hydrate]);

  useEffect(() => {
    if (accessToken) {
      // no-op on token refresh while a socket exists (only updates its auth);
      // creates a socket on login / when none exists
      connectSocket(queryClient);
    } else {
      disconnectSocket();
      // isolate accounts: a later login must never see this account's cache
      queryClient.clear();
      useGame.getState().reset();
    }
  }, [accessToken, queryClient]);
  // tear the socket down only when the app root unmounts, not on every token change
  useEffect(() => () => disconnectSocket(), []);

  if (!hydrated) return <View style={{ flex: 1, backgroundColor: colors.bg }} />;

  return (
    <QueryClientProvider client={queryClient}>
      <StatusBar style="light" />
      <Stack
        key={`${generation}:${worldId ?? "default"}`}
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: colors.bg },
        }}
      />
    </QueryClientProvider>
  );
}
