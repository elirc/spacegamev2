import { useState } from "react";
import { Link, router, Stack } from "expo-router";
import { Text, TextInput, View } from "react-native";
import { playerNameSchema } from "@warband/shared";
import { api } from "../../src/api/client";
import { useSession } from "../../src/stores/session";
import { Button, Card } from "../../src/components/ui";
import { colors, spacing } from "../../src/theme";

const inputStyle = {
  backgroundColor: colors.cardAlt,
  color: colors.text,
  borderRadius: 8,
  padding: 12,
  marginBottom: spacing.md,
};

export default function Register() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [playerName, setPlayerName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const setTokens = useSession((s) => s.setTokens);

  // same rule the server enforces (shared playerNameSchema)
  const nameValid = playerNameSchema.safeParse(playerName).success;
  const nameError =
    playerName.length > 0 && !nameValid
      ? "Name must be 3-20 characters: letters, digits, underscores — single spaces between words"
      : null;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{
        accessToken: string;
        refreshToken: string;
        player: { id: string; worldId: string };
      }>("/auth/register", { method: "POST", body: { email: email.trim(), password, playerName } });
      await setTokens(res.accessToken, res.refreshToken, res.player.id, undefined, res.player.worldId);
      router.replace("/(game)");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Registration failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ flex: 1, justifyContent: "center", padding: spacing.xl }}>
      <Stack.Screen options={{ title: "Register" }} />
      <Text style={{ color: colors.text, fontSize: 32, fontWeight: "800", textAlign: "center", marginBottom: spacing.xl }}>
        ⚔️ Warband
      </Text>
      <Card>
        <TextInput accessibilityLabel="Commander name"
          style={inputStyle}
          placeholder="Commander name"
          placeholderTextColor={colors.textDim}
          autoCapitalize="none"
          maxLength={20}
          value={playerName}
          onChangeText={setPlayerName}
        />
        {nameError ? (
          <Text style={{ color: colors.red, fontSize: 12, marginTop: -spacing.sm, marginBottom: spacing.md }}>
            {nameError}
          </Text>
        ) : null}
        <TextInput accessibilityLabel="Email"
          style={inputStyle}
          placeholder="Email"
          placeholderTextColor={colors.textDim}
          autoCapitalize="none"
          keyboardType="email-address"
          value={email}
          onChangeText={setEmail}
        />
        <TextInput accessibilityLabel="Password (8+ characters)"
          style={inputStyle}
          placeholder="Password (8+ characters)"
          placeholderTextColor={colors.textDim}
          secureTextEntry
          value={password}
          onChangeText={setPassword}
        />
        {error ? <Text style={{ color: colors.red, marginBottom: spacing.md }}>{error}</Text> : null}
        <Button
          title="Found your village"
          onPress={submit}
          loading={busy}
          disabled={!email.trim() || password.length < 8 || !nameValid}
        />
      </Card>
      <Link href="/(auth)/login" style={{ color: colors.blue, textAlign: "center", marginTop: spacing.md }}>
        Already have an account? Log in
      </Link>
    </View>
  );
}
