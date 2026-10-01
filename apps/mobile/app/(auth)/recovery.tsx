import { useState } from "react";
import { Link, Stack } from "expo-router";
import { ScrollView, Text, TextInput } from "react-native";
import { api } from "../../src/api/client";
import { Button, Card, ErrorNotice, Heading } from "../../src/components/ui";
import { colors, spacing } from "../../src/theme";

export default function Recovery() {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const input = { backgroundColor: colors.cardAlt, color: colors.text, minHeight: 44, padding: 12, marginBottom: spacing.md, borderRadius: 8 };
  const act = async (reset: boolean) => {
    setBusy(true); setError(null); setMessage("");
    try {
      const result = await api<{ message?: string }>(reset ? "/auth/reset-password" : "/auth/forgot-password", {
        method: "POST", body: reset ? { code: code.trim(), password } : { email: email.trim() }, retry: false,
      });
      setMessage(reset ? "Password changed. Sign in with your new password." : result.message ?? "Check your email for a code.");
      if (reset) { setDone(true); setCode(""); setPassword(""); }
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  return <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: spacing.xl, maxWidth: 600, width: "100%", alignSelf: "center" }}>
    <Stack.Screen options={{ title: "Account recovery" }} />
    <Heading>Recover your Warband account</Heading>
    <ErrorNotice error={error} />
    {!!message && <Text accessibilityLiveRegion="polite" style={{ color: colors.green, marginBottom: spacing.md }}>{message}</Text>}
    {!done && <>
      <Card><TextInput accessibilityLabel="Account email" placeholder="Account email" placeholderTextColor={colors.textDim} autoCapitalize="none" keyboardType="email-address" style={input} value={email} onChangeText={setEmail} />
        <Button title="Email recovery code" loading={busy} disabled={!email.trim()} onPress={() => void act(false)} /></Card>
      <Card><Heading>Already have a code?</Heading>
        <TextInput accessibilityLabel="Recovery code" placeholder="Paste recovery code" placeholderTextColor={colors.textDim} autoCapitalize="none" style={input} value={code} onChangeText={setCode} />
        <TextInput accessibilityLabel="New password, at least 8 characters" placeholder="New password (8+ characters)" placeholderTextColor={colors.textDim} secureTextEntry style={input} value={password} onChangeText={setPassword} />
        <Button title="Set new password" loading={busy} disabled={code.trim().length !== 64 || password.length < 8} onPress={() => void act(true)} /></Card>
    </>}
    <Link href="/(auth)/login" style={{ color: colors.blue, padding: spacing.md }}>Back to login</Link>
  </ScrollView>;
}
