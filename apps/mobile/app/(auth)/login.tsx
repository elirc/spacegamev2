import { useState } from "react";
import { Link, router, Stack } from "expo-router";
import { Text, TextInput, View } from "react-native";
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

export default function Login() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const setTokens = useSession((s) => s.setTokens);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ accessToken: string; refreshToken: string; player: { id: string; worldId: string } | null }>("/auth/login", {
        method: "POST",
        body: { email: email.trim(), password },
      });
      await setTokens(res.accessToken, res.refreshToken, res.player?.id, undefined, res.player?.worldId);
      router.replace("/(game)");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Login failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ flex: 1, justifyContent: "center", padding: spacing.xl }}>
      <Stack.Screen options={{ title: "Login" }} />
      <Text style={{ color: colors.text, fontSize: 32, fontWeight: "800", textAlign: "center", marginBottom: spacing.xl }}>
        ⚔️ Warband
      </Text>
      <Card>
        <TextInput accessibilityLabel="Email"
          style={inputStyle}
          placeholder="Email"
          placeholderTextColor={colors.textDim}
          autoCapitalize="none"
          keyboardType="email-address"
          value={email}
          onChangeText={setEmail}
        />
        <TextInput accessibilityLabel="Password"
          style={inputStyle}
          placeholder="Password"
          placeholderTextColor={colors.textDim}
          secureTextEntry
          value={password}
          onChangeText={setPassword}
        />
        {error ? <Text style={{ color: colors.red, marginBottom: spacing.md }}>{error}</Text> : null}
        <Button title="Log in" onPress={submit} loading={busy} disabled={!email || !password} />
      </Card>
      <Link href="/(auth)/recovery" style={{ color: colors.blue, textAlign: "center", padding: spacing.md }}>Forgot password?</Link>
      <Link href="/(auth)/register" style={{ color: colors.blue, textAlign: "center", marginTop: spacing.md }}>
        New commander? Create an account
      </Link>
    </View>
  );
}
