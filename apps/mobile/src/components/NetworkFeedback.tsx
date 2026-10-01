import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { Button, ErrorNotice } from "./ui";
import { colors, spacing } from "../theme";

/** Includes background refresh failures while keeping saved data visible. */
export function NetworkFeedback() {
  const qc = useQueryClient();
  const [queryFailure, setQueryFailure] = useState<{ key: string; error: unknown } | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  useEffect(() => {
    const queries = qc.getQueryCache().subscribe(() => {
      const failed = qc.getQueryCache().getAll().find((q) => q.getObserversCount() > 0 && q.state.status === "error");
      setQueryFailure(failed ? { key: String(failed.queryKey[0]).replace(/-/g, " "), error: failed.state.error } : null);
    });
    const mutations = qc.getMutationCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "error") setActionError(event.mutation.state.error);
      if (event.type === "updated" && event.action.type === "pending") setActionError(null);
    });
    return () => { queries(); mutations(); };
  }, [qc]);
  if (!queryFailure && !actionError) return null;
  return <View style={{ padding: spacing.sm, backgroundColor: colors.card, gap: spacing.sm }}>
    {queryFailure && <>
      <Text accessibilityRole="alert" style={{ color: colors.amber }}>Could not refresh {queryFailure.key}. Any saved data is still shown.</Text>
      <Button title="Retry connection" onPress={() => void qc.refetchQueries({ type: "active", predicate: (q) => q.state.status === "error" })} />
    </>}
    {!!actionError && <><ErrorNotice error={actionError} /><Button title="Dismiss message" onPress={() => setActionError(null)} /></>}
  </View>;
}
