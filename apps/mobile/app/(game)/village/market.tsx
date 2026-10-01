import { useState } from "react";
import { ScrollView, Text, TextInput, View } from "react-native";
import { MAX_TRADE_RATIO } from "@warband/shared";
import {
  useAcceptOffer,
  useCancelOffer,
  useCreateOffer,
  useMarket,
  useMarketOffers,
  useSendResources,
  useVillage,
} from "../../../src/api/hooks";
import { api } from "../../../src/api/client";
import type { MapVillage } from "../../../src/api/types";
import { useGame } from "../../../src/stores/game";
import { Countdown } from "../../../src/components/Countdown";
import { Button, Card, DisabledReason, EmptyState, Heading, QueryState, Row } from "../../../src/components/ui";
import { colors, spacing } from "../../../src/theme";

const numInput = {
  backgroundColor: colors.cardAlt,
  color: colors.text,
  borderRadius: 6,
  width: 70,
  padding: 6,
  textAlign: "center" as const,
};

function TripleInput({
  value,
  onChange,
}: {
  value: Record<string, string>;
  onChange: (v: Record<string, string>) => void;
}) {
  return (
    <Row style={{ gap: spacing.sm, justifyContent: "flex-start" }}>
      {(["wood", "clay", "iron"] as const).map((k) => (
        <View key={k} style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
          <Text>{k === "wood" ? "🪵" : k === "clay" ? "🧱" : "⛏️"}</Text>
          <TextInput accessibilityLabel="0"
            style={numInput}
            keyboardType="number-pad"
            placeholder="0"
            placeholderTextColor={colors.textDim}
            value={value[k] ?? ""}
            onChangeText={(t) => onChange({ ...value, [k]: t })}
          />
        </View>
      ))}
    </Row>
  );
}

const toNums = (v: Record<string, string>) => ({
  wood: parseInt(v.wood ?? "", 10) || 0,
  clay: parseInt(v.clay ?? "", 10) || 0,
  iron: parseInt(v.iron ?? "", 10) || 0,
});

export default function MarketScreen() {
  const { activeVillageId } = useGame();
  const villageQuery = useVillage(activeVillageId);
  const { data: village } = villageQuery;
  const marketQuery = useMarket(activeVillageId);
  const { data: market } = marketQuery;
  const offers = useMarketOffers();
  const createOffer = useCreateOffer(activeVillageId);
  const cancelOffer = useCancelOffer();
  const acceptOffer = useAcceptOffer();
  const sendResources = useSendResources(activeVillageId);

  const [offerIn, setOfferIn] = useState<Record<string, string>>({});
  const [askIn, setAskIn] = useState<Record<string, string>>({});
  const [sendIn, setSendIn] = useState<Record<string, string>>({});
  const [sendCoords, setSendCoords] = useState({ x: "", y: "" });
  const [error, setError] = useState<string | null>(null);

  if (!village) return <QueryState query={villageQuery} label="Loading village…" />;
  if (village.buildings.MARKET < 1) {
    return (
      <EmptyState
        title="No Market yet"
        body="Build a Market (requires HQ 3 + Warehouse 2) to trade with other players and send resources to allies."
      />
    );
  }
  if (!market) return <QueryState query={marketQuery} label="Loading market…" />;

  const offerRows = offers.data?.pages.flatMap((p) => p.offers) ?? [];
  const onError = (err: unknown) => setError(err instanceof Error ? err.message : "Failed");

  const doSend = async () => {
    setError(null);
    const x = parseInt(sendCoords.x, 10);
    const y = parseInt(sendCoords.y, 10);
    if (Number.isNaN(x) || Number.isNaN(y)) return setError("Enter target coordinates");
    try {
      const res = await api<{ villages: MapVillage[] }>(`/map?x=${x}&y=${y}&radius=1`);
      const target = res.villages.find((v) => v.x === x && v.y === y);
      if (!target) return setError("No village at those coordinates");
      sendResources.mutate(
        { targetVillageId: target.id, ...toNums(sendIn) },
        { onSuccess: () => setSendIn({}), onError },
      );
    } catch (err) {
      onError(err);
    }
  };

  return (
    <ScrollView contentContainerStyle={{ padding: spacing.md }}>
      <Heading>
        ⚖️ Market Lv {market.marketLevel} · {market.merchantsFree}/{market.merchantsTotal} merchants
        (carry {market.merchantCarry} each)
      </Heading>
      {error ? <Text style={{ color: colors.red, marginBottom: spacing.sm }}>{error}</Text> : null}

      {/* shipments */}
      {(market.shipmentsOut.length > 0 || market.shipmentsIn.length > 0) && (
        <Card>
          <Heading>🚚 Shipments</Heading>
          {market.shipmentsIn.map((s) => (
            <Row key={s.id} style={{ marginBottom: 4 }}>
              <Text style={{ color: colors.green, flex: 1 }} numberOfLines={1}>
                ⬅ from {s.fromVillage.name}: 🪵{Math.floor(s.wood)} 🧱{Math.floor(s.clay)} ⛏️{Math.floor(s.iron)}
              </Text>
              <Countdown to={s.arrivesAt} />
            </Row>
          ))}
          {market.shipmentsOut.map((s) => (
            <Row key={s.id} style={{ marginBottom: 4 }}>
              <Text style={{ color: colors.textDim, flex: 1 }} numberOfLines={1}>
                {s.status === "RETURNING"
                  ? `↩ ${s.merchantCount} merchants returning`
                  : `➡ to ${s.toVillage.name}: 🪵${Math.floor(s.wood)} 🧱${Math.floor(s.clay)} ⛏️${Math.floor(s.iron)}`}
              </Text>
              <Countdown to={s.arrivesAt} />
            </Row>
          ))}
        </Card>
      )}

      {/* direct send */}
      <Card>
        <Heading>🎁 Send resources</Heading>
        <TripleInput value={sendIn} onChange={setSendIn} />
        <Row style={{ gap: spacing.sm, marginVertical: spacing.sm }}>
          <TextInput accessibilityLabel="x"
            style={{ ...numInput, flex: 1 }}
            keyboardType="number-pad"
            placeholder="x"
            placeholderTextColor={colors.textDim}
            value={sendCoords.x}
            onChangeText={(t) => setSendCoords((c) => ({ ...c, x: t }))}
          />
          <TextInput accessibilityLabel="y"
            style={{ ...numInput, flex: 1 }}
            keyboardType="number-pad"
            placeholder="y"
            placeholderTextColor={colors.textDim}
            value={sendCoords.y}
            onChangeText={(t) => setSendCoords((c) => ({ ...c, y: t }))}
          />
          <Button
            title="Send"
            loading={sendResources.isPending}
            onPress={() => void doSend()}
          />
        </Row>
        <DisabledReason reason="Perfect for stacking an ally before an incoming attack" />
      </Card>

      {/* create offer */}
      <Card>
        <Heading>📤 Create offer</Heading>
        <Text style={{ color: colors.textDim, fontSize: 12, marginBottom: 4 }}>You give:</Text>
        <TripleInput value={offerIn} onChange={setOfferIn} />
        <Text style={{ color: colors.textDim, fontSize: 12, marginVertical: 4 }}>You want:</Text>
        <TripleInput value={askIn} onChange={setAskIn} />
        <View style={{ marginTop: spacing.sm }}>
          <Button
            title="Post offer"
            loading={createOffer.isPending}
            onPress={() => {
              setError(null);
              createOffer.mutate(
                { offer: toNums(offerIn), ask: toNums(askIn) },
                { onSuccess: () => { setOfferIn({}); setAskIn({}); }, onError },
              );
            }}
          />
        </View>
        <DisabledReason reason={`Goods are escrowed while the offer is open · max ${MAX_TRADE_RATIO}:1 value ratio`} />
      </Card>

      {/* my open offers */}
      {market.myOffers.length > 0 && (
        <Card>
          <Heading>My open offers</Heading>
          {market.myOffers.map((o) => (
            <Row key={o.id} style={{ marginBottom: spacing.sm }}>
              <Text style={{ color: colors.text, flex: 1, fontSize: 13 }}>
                🪵{o.offerWood} 🧱{o.offerClay} ⛏️{o.offerIron} → 🪵{o.askWood} 🧱{o.askClay} ⛏️{o.askIron}
              </Text>
              <Button title="✕" danger onPress={() => cancelOffer.mutate(o.id)} />
            </Row>
          ))}
        </Card>
      )}

      {/* world offers */}
      <Heading>🌍 Offers in this world</Heading>
      {offerRows.length === 0 && (
        <EmptyState title="No open offers" body="Post the first offer above." />
      )}
      {offerRows.map((o) => (
        <Card key={o.id}>
          <Row>
            <View style={{ flex: 1 }}>
              <Text style={{ color: colors.text, fontSize: 13 }}>
                They give 🪵{o.offer.wood} 🧱{o.offer.clay} ⛏️{o.offer.iron}
              </Text>
              <Text style={{ color: colors.text, fontSize: 13 }}>
                They want 🪵{o.ask.wood} 🧱{o.ask.clay} ⛏️{o.ask.iron}
              </Text>
              <Text style={{ color: colors.textDim, fontSize: 11 }}>
                {o.ownerName} · {o.village.name} ({o.village.x}|{o.village.y})
              </Text>
            </View>
            {!o.mine && (
              <Button
                title="Accept"
                loading={acceptOffer.isPending}
                onPress={() => {
                  setError(null);
                  acceptOffer.mutate({ offerId: o.id, villageId: village.id }, { onError });
                }}
              />
            )}
          </Row>
        </Card>
      ))}
      {offers.hasNextPage && <Button title="More offers" onPress={() => void offers.fetchNextPage()} />}
    </ScrollView>
  );
}
