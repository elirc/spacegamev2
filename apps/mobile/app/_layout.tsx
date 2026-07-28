import { useEffect, useState } from "react";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { AppState, type AppStateStatus, Platform, View } from "react-native";
import { useSession } from "../src/stores/session";
import { useGame } from "../src/stores/game";
import { connectSocket, disconnectSocket } from "../src/socket";
import { colors } from "../src/theme";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, refetchOnWindowFocus: true },
  },
});

// TanStack Query refetch-on-focus for React Native
function onAppStateChange(status: AppStateStatus) {
  if (Platform.OS !== "web") focusManager.setFocused(status === "active");
}

export default function RootLayout() {
  const { hydrate, hydrated, accessToken } = useSession();
  const [socketReady, setSocketReady] = useState(false);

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
      setSocketReady(true);
    } else {
      disconnectSocket();
      setSocketReady(false);
      // isolate accounts: a later login must never see this account's cache
      queryClient.clear();
      useGame.getState().reset();
    }
  }, [accessToken]);
  // tear the socket down only when the app root unmounts, not on every token change
  useEffect(() => () => disconnectSocket(), []);
  void socketReady;

  if (!hydrated) return <View style={{ flex: 1, backgroundColor: colors.bg }} />;

  return (
    <QueryClientProvider client={queryClient}>
      <StatusBar style="light" />
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: colors.bg },
        }}
      />
    </QueryClientProvider>
  );
}
