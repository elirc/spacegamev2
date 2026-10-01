import { useState } from "react";
import { FlatList, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { Alert } from "../../src/lib/alert";
import {
  useAlliance,
  useAllianceApplications,
  useAllianceDirectory,
  useAllianceMessages,
  useAnswerApplication,
  useAnswerInvite,
  useCreateAlliance,
  useInviteToAlliance,
  useKickMember,
  useLeaveAlliance,
  useMe,
  useMyInvites,
  useSendAllianceMessage,
  useSendWorldMessage,
  useSetMemberRole,
  useWarRoom,
  useWorldChat,
} from "../../src/api/hooks";
import { api } from "../../src/api/client";
import { Countdown, useNow } from "../../src/components/Countdown";
import { Button, Card, EmptyState, Heading, QueryState, Row } from "../../src/components/ui";
import { colors, spacing } from "../../src/theme";

type Tab = "chat" | "war" | "members";

export default function AllianceScreen() {
  const meQuery = useMe();
  const { data: me, refetch: refetchMe } = meQuery;
  const allianceId = me?.alliance?.id ?? null;
  const [scope, setScope] = useState<"tribe" | "world">("tribe");

  if (!me) return <QueryState query={meQuery} label="Loading alliance…" />;
  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", paddingHorizontal: spacing.md, paddingTop: spacing.md, gap: spacing.sm }}>
        {(["tribe", "world"] as const).map((s) => (
          <Pressable
            key={s}
            onPress={() => setScope(s)}
            style={{
              flex: 1,
              backgroundColor: scope === s ? colors.cardAlt : "transparent",
              borderRadius: 8,
              paddingVertical: 6,
              alignItems: "center",
              borderWidth: 1,
              borderColor: scope === s ? colors.blue : colors.border,
            }}
          >
            <Text style={{ color: colors.text, fontWeight: "600" }}>
              {s === "tribe" ? "🛡️ Tribe" : "🌍 World chat"}
            </Text>
          </Pressable>
        ))}
      </View>
      {scope === "world" ? (
        <WorldChatTab />
      ) : allianceId ? (
        <MemberView allianceId={allianceId} />
      ) : (
        <DirectoryView onJoined={() => void refetchMe()} />
      )}
    </View>
  );
}

function WorldChatTab() {
  const query = useWorldChat();
  const { data, fetchNextPage, hasNextPage } = query;
  const send = useSendWorldMessage();
  const [text, setText] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const messages = data?.pages.flatMap((p) => p.messages) ?? [];
  if (!data) return <QueryState query={query} label="Loading world chat…" />;

  return (
    <View style={{ flex: 1, padding: spacing.md }}>
      <FlatList
        inverted
        data={messages}
        keyExtractor={(m) => m.id}
        onEndReached={() => hasNextPage && void fetchNextPage()}
        ListEmptyComponent={
          <EmptyState title="A quiet world" body="Say hello to every player on this world." />
        }
        renderItem={({ item }) => (
          <View style={{ marginBottom: spacing.sm }}>
            <Text style={{ color: colors.green, fontSize: 12, fontWeight: "700" }}>
              {item.player.name}{" "}
              <Text style={{ color: colors.textDim, fontWeight: "400" }}>
                {new Date(item.createdAt).toLocaleTimeString()}
              </Text>
            </Text>
            <Text style={{ color: colors.text }}>{item.body}</Text>
          </View>
        )}
      />
      <Row style={{ gap: spacing.sm, marginTop: spacing.sm }}>
        <TextInput accessibilityLabel="Message the whole world…"
          style={{ backgroundColor: colors.card, color: colors.text, borderRadius: 8, padding: 10, flex: 1 }}
          placeholder="Message the whole world…"
          placeholderTextColor={colors.textDim}
          value={text}
          onChangeText={setText}
          maxLength={500}
        />
        <Button
          title="Send"
          disabled={!text.trim()}
          loading={send.isPending}
          onPress={() =>
            send.mutate(text.trim(), {
              onSuccess: () => {
                setText("");
                setSendError(null);
              },
              onError: (e) => setSendError(e instanceof Error ? e.message : "Failed to send"),
            })
          }
        />
      </Row>
      {sendError ? (
        <Text style={{ color: colors.red, fontSize: 12, marginTop: spacing.xs }}>{sendError}</Text>
      ) : null}
    </View>
  );
}

function DirectoryView({ onJoined }: { onJoined: () => void }) {
  const query = useAllianceDirectory();
  const { data } = query;
  const { data: invites } = useMyInvites();
  const answerInvite = useAnswerInvite();
  const createAlliance = useCreateAlliance();
  const [tag, setTag] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [applying, setApplying] = useState<string | null>(null);
  if (!data) return <QueryState query={query} label="Loading alliance directory…" />;

  const apply = async (id: string) => {
    setApplying(id);
    setError(null);
    try {
      await api(`/alliances/${id}/applications`, { method: "POST", body: {} });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed");
    } finally {
      setApplying(null);
    }
  };

  return (
    <ScrollView contentContainerStyle={{ padding: spacing.md }}>
      {(invites?.invites.length ?? 0) > 0 && (
        <Card style={{ borderColor: colors.blue }}>
          <Heading>📨 Invites</Heading>
          {invites!.invites.map((inv) => (
            <Row key={inv.id} style={{ marginBottom: spacing.sm }}>
              <Text style={{ color: colors.text }}>
                [{inv.alliance.tag}] {inv.alliance.name}
              </Text>
              <View style={{ flexDirection: "row", gap: spacing.sm }}>
                <Button
                  title="Join"
                  onPress={() =>
                    answerInvite.mutate({ id: inv.id, accept: true }, { onSuccess: onJoined })
                  }
                />
                <Button title="✕" danger onPress={() => answerInvite.mutate({ id: inv.id, accept: false })} />
              </View>
            </Row>
          ))}
        </Card>
      )}

      <Card>
        <Heading>Found an alliance</Heading>
        <Row style={{ gap: spacing.sm, marginBottom: spacing.sm }}>
          <TextInput accessibilityLabel="TAG"
            style={{ backgroundColor: colors.cardAlt, color: colors.text, borderRadius: 6, padding: 8, width: 80 }}
            placeholder="TAG"
            placeholderTextColor={colors.textDim}
            autoCapitalize="characters"
            maxLength={5}
            value={tag}
            onChangeText={setTag}
          />
          <TextInput accessibilityLabel="Alliance name"
            style={{ backgroundColor: colors.cardAlt, color: colors.text, borderRadius: 6, padding: 8, flex: 1 }}
            placeholder="Alliance name"
            placeholderTextColor={colors.textDim}
            maxLength={30}
            value={name}
            onChangeText={setName}
          />
        </Row>
        {error ? <Text style={{ color: colors.red, marginBottom: spacing.sm }}>{error}</Text> : null}
        <Button
          title="Create"
          disabled={tag.length < 2 || name.length < 3}
          loading={createAlliance.isPending}
          onPress={() => {
            // mirror the server's createAllianceSchema tag rule
            if (!/^[a-zA-Z0-9]{2,5}$/.test(tag)) {
              setError("Tag must be 2-5 letters or digits — no spaces or symbols");
              return;
            }
            setError(null);
            createAlliance.mutate(
              { tag, name },
              { onSuccess: onJoined, onError: (e) => setError(e instanceof Error ? e.message : "Failed") },
            );
          }}
        />
      </Card>

      <Heading>Alliances of this world</Heading>
      {(data?.alliances ?? []).map((a) => (
        <Card key={a.id}>
          <Row>
            <View>
              <Text style={{ color: colors.text, fontWeight: "700" }}>
                [{a.tag}] {a.name}
              </Text>
              <Text style={{ color: colors.textDim, fontSize: 12 }}>
                {a.members} members · {a.points} points
              </Text>
            </View>
            <Button title="Apply" loading={applying === a.id} onPress={() => void apply(a.id)} />
          </Row>
        </Card>
      ))}
      {(data?.alliances.length ?? 0) === 0 && (
        <EmptyState title="No alliances yet" body="Be the first — create one above." />
      )}
    </ScrollView>
  );
}

function MemberView({ allianceId }: { allianceId: string }) {
  const [tab, setTab] = useState<Tab>("chat");
  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", padding: spacing.md, gap: spacing.sm }}>
        {(["chat", "war", "members"] as Tab[]).map((t) => (
          <Pressable
            key={t}
            onPress={() => setTab(t)}
            style={{
              flex: 1,
              backgroundColor: tab === t ? colors.blue : colors.card,
              borderRadius: 8,
              paddingVertical: 8,
              alignItems: "center",
            }}
          >
            <Text style={{ color: colors.text, fontWeight: "600" }}>
              {t === "chat" ? "💬 Chat" : t === "war" ? "⚔️ War room" : "👥 Members"}
            </Text>
          </Pressable>
        ))}
      </View>
      {tab === "chat" && <ChatTab allianceId={allianceId} />}
      {tab === "war" && <WarRoomTab allianceId={allianceId} />}
      {tab === "members" && <MembersTab allianceId={allianceId} />}
    </View>
  );
}

function ChatTab({ allianceId }: { allianceId: string }) {
  const query = useAllianceMessages(allianceId);
  const { data, fetchNextPage, hasNextPage } = query;
  const send = useSendAllianceMessage(allianceId);
  const [text, setText] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const messages = data?.pages.flatMap((p) => p.messages) ?? [];
  if (!data) return <QueryState query={query} label="Loading alliance chat…" />;

  return (
    <View style={{ flex: 1, padding: spacing.md }}>
      <FlatList
        inverted
        data={messages}
        keyExtractor={(m) => m.id}
        onEndReached={() => hasNextPage && void fetchNextPage()}
        ListEmptyComponent={<EmptyState title="Quiet in here" body="Say hello to your tribe." />}
        renderItem={({ item }) => (
          <View style={{ marginBottom: spacing.sm }}>
            <Text style={{ color: colors.blue, fontSize: 12, fontWeight: "700" }}>
              {item.player.name}{" "}
              <Text style={{ color: colors.textDim, fontWeight: "400" }}>
                {new Date(item.createdAt).toLocaleTimeString()}
              </Text>
            </Text>
            <Text style={{ color: colors.text }}>{item.body}</Text>
          </View>
        )}
      />
      <Row style={{ gap: spacing.sm, marginTop: spacing.sm }}>
        <TextInput accessibilityLabel="Message (@name to mention)"
          style={{ backgroundColor: colors.card, color: colors.text, borderRadius: 8, padding: 10, flex: 1 }}
          placeholder="Message (@name to mention)"
          placeholderTextColor={colors.textDim}
          value={text}
          onChangeText={setText}
          maxLength={500}
        />
        <Button
          title="Send"
          disabled={!text.trim()}
          loading={send.isPending}
          onPress={() =>
            send.mutate(text.trim(), {
              onSuccess: () => {
                setText("");
                setSendError(null);
              },
              onError: (e) => setSendError(e instanceof Error ? e.message : "Failed to send"),
            })
          }
        />
      </Row>
      {sendError ? (
        <Text style={{ color: colors.red, fontSize: 12, marginTop: spacing.xs }}>{sendError}</Text>
      ) : null}
    </View>
  );
}

function WarRoomTab({ allianceId }: { allianceId: string }) {
  const query = useWarRoom(allianceId);
  const { data } = query;
  const now = useNow();
  if (!data) return <QueryState query={query} label="Loading war room…" />;
  const incoming = data?.incoming ?? [];
  return (
    <ScrollView contentContainerStyle={{ padding: spacing.md }}>
      {incoming.length === 0 && (
        <EmptyState
          title="No shared incoming attacks"
          body="Members who enable 'Share incoming attacks' (Profile tab) appear here when under fire."
        />
      )}
      {incoming.map((c) => {
        const soon = new Date(c.arrivesAt).getTime() - now < 10 * 60_000; // red pulse if <10 min
        return (
          <Card key={c.commandId} style={soon ? { borderColor: colors.red } : undefined}>
            <Row>
              <View style={{ flex: 1 }}>
                <Text style={{ color: soon ? colors.red : colors.text, fontWeight: "700" }}>
                  ⚔️ {c.target.name} ({c.target.x}|{c.target.y})
                </Text>
                <Text style={{ color: colors.textDim, fontSize: 12 }}>
                  {c.target.owner} ← attacked by {c.attackerName}
                </Text>
              </View>
              <Countdown to={c.arrivesAt} />
            </Row>
          </Card>
        );
      })}
    </ScrollView>
  );
}

function MembersTab({ allianceId }: { allianceId: string }) {
  const { data: me } = useMe();
  const { data } = useAlliance(allianceId);
  const myRole = me?.role ?? "MEMBER";
  const isLeader = myRole === "LEADER";
  const isOfficer = isLeader || myRole === "OFFICER";

  const { data: apps } = useAllianceApplications(isOfficer ? allianceId : null);
  const answerApplication = useAnswerApplication(allianceId);
  const invite = useInviteToAlliance(allianceId);
  const kick = useKickMember(allianceId);
  const setRole = useSetMemberRole(allianceId);
  const leave = useLeaveAlliance();

  const [inviteName, setInviteName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const showError = (e: unknown) => setError(e instanceof Error ? e.message : "Failed");

  const confirmKick = (m: { id: string; name: string }) =>
    Alert.alert("Kick member?", `${m.name} will be removed and their support troops sent home.`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Kick",
        style: "destructive",
        onPress: () => {
          setError(null);
          kick.mutate(m.id, { onError: showError });
        },
      },
    ]);

  const confirmMakeLeader = (m: { id: string; name: string }) =>
    Alert.alert("Transfer leadership?", `${m.name} becomes leader — you become a member.`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Make leader",
        style: "destructive",
        onPress: () => {
          setError(null);
          setRole.mutate({ playerId: m.id, role: "LEADER" }, { onError: showError });
        },
      },
    ]);

  const confirmLeave = () =>
    Alert.alert("Leave alliance?", "You cannot rejoin an alliance for 24 hours.", [
      { text: "Stay", style: "cancel" },
      {
        text: "Leave",
        style: "destructive",
        onPress: () => {
          setError(null);
          // leaders with members get the server's TRANSFER_FIRST error surfaced below
          leave.mutate(allianceId, { onError: showError });
        },
      },
    ]);

  return (
    <ScrollView contentContainerStyle={{ padding: spacing.md }}>
      {error ? (
        <Text style={{ color: colors.red, marginBottom: spacing.sm }}>{error}</Text>
      ) : null}

      {isOfficer && (apps?.applications.length ?? 0) > 0 && (
        <Card style={{ borderColor: colors.blue }}>
          <Heading>📨 Applications</Heading>
          {apps!.applications.map((a) => (
            <Row key={a.id} style={{ marginBottom: spacing.sm }}>
              <View style={{ flex: 1 }}>
                <Text style={{ color: colors.text, fontWeight: "600" }}>{a.player.name}</Text>
                <Text style={{ color: colors.textDim, fontSize: 12 }}>{a.player.points} points</Text>
              </View>
              <View style={{ flexDirection: "row", gap: spacing.sm }}>
                <Button
                  title="Accept"
                  loading={answerApplication.isPending}
                  onPress={() => {
                    setError(null);
                    answerApplication.mutate({ id: a.id, accept: true }, { onError: showError });
                  }}
                />
                <Button
                  title="✕"
                  danger
                  onPress={() => {
                    setError(null);
                    answerApplication.mutate({ id: a.id, accept: false }, { onError: showError });
                  }}
                />
              </View>
            </Row>
          ))}
        </Card>
      )}

      {isOfficer && (
        <Card>
          <Heading>Invite a player</Heading>
          <Row style={{ gap: spacing.sm }}>
            <TextInput accessibilityLabel="Player name"
              style={{ backgroundColor: colors.cardAlt, color: colors.text, borderRadius: 6, padding: 8, flex: 1 }}
              placeholder="Player name"
              placeholderTextColor={colors.textDim}
              autoCapitalize="none"
              maxLength={20}
              value={inviteName}
              onChangeText={setInviteName}
            />
            <Button
              title="Invite"
              disabled={inviteName.trim().length < 3}
              loading={invite.isPending}
              onPress={() => {
                setError(null);
                invite.mutate(inviteName.trim(), {
                  onSuccess: () => setInviteName(""),
                  onError: showError,
                });
              }}
            />
          </Row>
        </Card>
      )}

      {(data?.members ?? []).map((m) => {
        const isSelf = m.id === me?.id;
        // Doc 02 §3: leader manages anyone but themselves; officers kick members only
        const canKick = !isSelf && m.role !== "LEADER" && (isLeader || (isOfficer && m.role === "MEMBER"));
        const canPromote = isLeader && !isSelf && m.role === "MEMBER";
        const canDemote = isLeader && !isSelf && m.role === "OFFICER";
        const canMakeLeader = isLeader && !isSelf && m.role !== "LEADER";
        return (
          <Card key={m.id}>
            <Row>
              <View style={{ flex: 1 }}>
                <Text style={{ color: colors.text, fontWeight: "600" }}>
                  {m.role === "LEADER" ? "👑 " : m.role === "OFFICER" ? "⭐ " : ""}
                  {m.name}
                  {isSelf ? " (you)" : ""}
                </Text>
                <Text style={{ color: colors.textDim, fontSize: 12 }}>
                  {m.points} points · {m.villages} village{m.villages === 1 ? "" : "s"}
                </Text>
              </View>
              <View style={{ flexDirection: "row", gap: spacing.sm }}>
                {canPromote && (
                  <Button
                    title="⭐"
                    subtitle="Promote"
                    onPress={() => {
                      setError(null);
                      setRole.mutate({ playerId: m.id, role: "OFFICER" }, { onError: showError });
                    }}
                  />
                )}
                {canDemote && (
                  <Button
                    title="⬇️"
                    subtitle="Demote"
                    onPress={() => {
                      setError(null);
                      setRole.mutate({ playerId: m.id, role: "MEMBER" }, { onError: showError });
                    }}
                  />
                )}
                {canMakeLeader && (
                  <Button title="👑" subtitle="Leader" onPress={() => confirmMakeLeader(m)} />
                )}
                {canKick && <Button title="✕" danger onPress={() => confirmKick(m)} />}
              </View>
            </Row>
          </Card>
        );
      })}

      <View style={{ marginTop: spacing.sm }}>
        <Button title="Leave alliance" danger loading={leave.isPending} onPress={confirmLeave} />
      </View>
    </ScrollView>
  );
}
