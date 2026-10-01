import { ScrollView, Text } from "react-native";
import { router } from "expo-router";
import { Button, Card, Heading } from "../../src/components/ui";
import { colors, spacing } from "../../src/theme";

const lessons = [
  ["Grow your village", "Upgrade Timber Camp, Clay Pit and Iron Mine for steady income. Your Warehouse caps stored resources; your Farm limits army population. Queued troops and armies away from home still use population."],
  ["Plan an army", "The Barracks maximum accounts for resources and population. The slowest selected unit sets travel time. Use the rally arrival preview before you send. You can cancel a march during its first 60 seconds; your army then travels home."],
  ["Scout before attacking", "Scouts reveal resources, buildings and troops. Beginner protection restricts attacks on players. Attacking alliance members requires a warning confirmation. Read battle reports to understand losses and loot."],
  ["Support your alliance", "Send support to reinforce another village. Support stays there until recalled or expelled. In your sending village, Support lists stationed troops and lets you recall all or choose counts. They occupy your Farm until they return or are lost."],
  ["Trade resources", "Build a Market to use merchants. Offers hold your offered resources until accepted or cancelled. Merchants carry goods out and must travel home before reuse. Direct transfers have a rolling 24-hour net transfer cap of 100,000 resources per player."],
  ["Conquer villages", "Build an Academy and mint gold coins to raise your noble limit. Winning noble attacks reduce loyalty by 20–35. At zero loyalty, ownership changes. If you lose your last village, you receive a fresh village and protection."],
  ["Worlds and events", "Each world has separate villages, alliances and rankings. Choose a world in Profile. Points Sprint counts point changes applied by the server during its advertised window; late processing after the deadline does not earn points. Finished scores stay fixed."],
  ["Your account and history", "Use Forgot password on the login screen to request a recovery code when your server supports email delivery. Reports are retained for 30 days. Chat and completed market offers are retained for 90 days."],
];
export default function Guide() {
  return <ScrollView contentContainerStyle={{ padding: spacing.md }}>
    <Heading>Warband field guide</Heading>
    {lessons.map(([title, body]) => <Card key={title}><Heading>{title}</Heading><Text style={{ color: colors.text, lineHeight: 23 }}>{body}</Text></Card>)}
    <Button title="Back to village" onPress={() => router.replace("/(game)")} />
  </ScrollView>;
}
