import { Redirect, Stack, router } from "expo-router";
import { ActivityIndicator, Text, View } from "react-native";
import { useAdminSession, adminError } from "../../src/api/admin";
import { Button, Card, Heading } from "../../src/components/ui";
import { useSession } from "../../src/stores/session";
import { colors, spacing } from "../../src/theme";

export default function AdminLayout() {
  const token = useSession((state) => state.accessToken);
  const session = useAdminSession();
  if (!token) return <Redirect href="/(auth)/login" />;
  if (session.isPending)
    return (
      <View
        style={{
          flex: 1,
          justifyContent: "center",
          backgroundColor: colors.bg,
        }}
      >
        <ActivityIndicator color={colors.blue} />
        <Text
          style={{
            color: colors.text,
            textAlign: "center",
            marginTop: spacing.md,
          }}
        >
          Checking administrator access…
        </Text>
      </View>
    );
  if (session.isError || session.data?.role !== "ADMIN")
    return (
      <View
        style={{ flex: 1, backgroundColor: colors.bg, padding: spacing.xl }}
      >
        <Card>
          <Heading>Administrator access</Heading>
          <Text style={{ color: colors.textDim, marginBottom: spacing.md }}>
            {adminError(session.error)}
          </Text>
          <Button title="Try again" onPress={() => void session.refetch()} />
          <View style={{ height: spacing.sm }} />
          <Button
            title="Back to game"
            onPress={() => router.replace("/(game)/profile")}
          />
        </Card>
      </View>
    );
  return (
    <Stack
      screenOptions={{
        headerStyle: { backgroundColor: colors.card },
        headerTintColor: colors.text,
        contentStyle: { backgroundColor: colors.bg },
      }}
    >
      <Stack.Screen name="bots" options={{ title: "Bot administration" }} />
    </Stack>
  );
}
