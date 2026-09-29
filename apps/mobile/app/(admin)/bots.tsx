import { useEffect, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { router } from "expo-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  botConfigPatchSchema,
  botWorldPolicySchema,
  type BotConfigPatch,
  type EffectiveBotConfig,
} from "@warband/shared";
import {
  adminApi,
  adminError,
  type AdminBot,
  type BotAssignment,
  type BotCatalog,
  type BotCohort,
  type BotProfile,
  type WorldBotSettings,
} from "../../src/api/admin";
import { useWorlds } from "../../src/api/hooks";
import { Button, Card, Heading, Row } from "../../src/components/ui";
import { colors, spacing } from "../../src/theme";

const json = (value: unknown) => JSON.stringify(value, null, 2);
const label = (value: string) =>
  value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[-_]/g, " ")
    .replace(/^./, (s) => s.toUpperCase());
const time = (value?: string | null) =>
  value ? new Date(value).toLocaleString() : "Never";
const styles = StyleSheet.create({
  content: {
    padding: spacing.md,
    width: "100%",
    maxWidth: 1100,
    alignSelf: "center",
    paddingBottom: 70,
  },
  text: { color: colors.text, fontSize: 14, lineHeight: 21 },
  dim: { color: colors.textDim, fontSize: 13, lineHeight: 20 },
  small: { color: colors.textDim, fontSize: 12, lineHeight: 18 },
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.sm,
    alignItems: "center",
    marginBottom: spacing.sm,
  },
  input: {
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.border,
    color: colors.text,
    borderRadius: 8,
    padding: 10,
    minHeight: 42,
  },
  field: { marginBottom: spacing.md },
  chip: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  notice: {
    backgroundColor: colors.bg,
    borderLeftWidth: 3,
    borderLeftColor: colors.blue,
    padding: spacing.md,
    marginVertical: spacing.sm,
  },
});
function Copy({
  children,
  dim = false,
}: {
  children: ReactNode;
  dim?: boolean;
}) {
  return <Text style={dim ? styles.dim : styles.text}>{children}</Text>;
}
function Field({
  title,
  value,
  onChange,
  multiline = false,
  hint,
}: {
  title: string;
  value: string;
  onChange: (v: string) => void;
  multiline?: boolean;
  hint?: string;
}) {
  return (
    <View style={styles.field}>
      <Text style={[styles.dim, { marginBottom: 4 }]}>{title}</Text>
      <TextInput
        accessibilityLabel={title}
        value={value}
        onChangeText={onChange}
        multiline={multiline}
        autoCapitalize="none"
        autoCorrect={false}
        style={[
          styles.input,
          multiline && {
            minHeight: 180,
            textAlignVertical: "top",
            fontFamily: "monospace",
            fontSize: 12,
          },
        ]}
      />
      {hint && <Text style={styles.small}>{hint}</Text>}
    </View>
  );
}
function Toggle({
  title,
  value,
  onChange,
}: {
  title: string;
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <Row style={{ marginBottom: spacing.sm, gap: spacing.md }}>
      <Text style={[styles.text, { flex: 1 }]}>{title}</Text>
      <Switch
        accessibilityLabel={title}
        value={value}
        onValueChange={onChange}
        trackColor={{ true: colors.blue, false: colors.border }}
      />
    </Row>
  );
}
function Choices({
  value,
  options,
  onChange,
}: {
  value: string;
  options: Array<{ value: string; title: string }>;
  onChange: (value: string) => void;
}) {
  return (
    <View style={styles.row}>
      {options.map((option) => (
        <Pressable
          key={option.value}
          accessibilityRole="button"
          accessibilityState={{ selected: value === option.value }}
          onPress={() => onChange(option.value)}
          style={[
            styles.chip,
            value === option.value && {
              backgroundColor: colors.blue,
              borderColor: colors.blue,
            },
          ]}
        >
          <Text style={styles.text}>{option.title}</Text>
        </Pressable>
      ))}
    </View>
  );
}
function ErrorNote({ error }: { error: unknown }) {
  return error ? (
    <View
      accessibilityRole="alert"
      style={[styles.notice, { borderLeftColor: colors.red }]}
    >
      <Text selectable style={{ color: colors.text }}>
        {adminError(error)}
      </Text>
    </View>
  ) : null;
}
function DataState({
  query,
}: {
  query: { isPending: boolean; error: unknown; refetch: () => unknown };
}) {
  return query.isPending ? (
    <ActivityIndicator color={colors.blue} style={{ margin: spacing.md }} />
  ) : query.error ? (
    <View>
      <ErrorNote error={query.error} />
      <Button title="Refresh and retry" onPress={() => void query.refetch()} />
    </View>
  ) : null;
}
function JsonView({
  title,
  value,
  open = false,
}: {
  title: string;
  value: unknown;
  open?: boolean;
}) {
  const [expanded, setExpanded] = useState(open);
  return (
    <View style={{ marginVertical: spacing.sm }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
      >
        <Text
          style={{ color: colors.text, fontWeight: "600", paddingVertical: 8 }}
        >
          {expanded ? "−" : "+"} {title}
        </Text>
      </Pressable>
      {expanded && (
        <Text
          selectable
          style={[
            styles.small,
            {
              fontFamily: "monospace",
              padding: spacing.sm,
              backgroundColor: colors.bg,
            },
          ]}
        >
          {json(value)}
        </Text>
      )}
    </View>
  );
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function PreviewSummary({ value }: { value: unknown }) {
  if (!isRecord(value))
    return <JsonView title="Full server preview" value={value} />;
  const effective =
    isRecord(value.effective) && isRecord(value.effective.config)
      ? value.effective.config
      : null;
  const before = isRecord(value.before) ? value.before : null;
  const flatten = (
    object: Record<string, unknown>,
    prefix = "",
  ): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(object).flatMap(([key, item]) => {
        const path = prefix ? `${prefix}.${key}` : key;
        return isRecord(item)
          ? Object.entries(flatten(item, path))
          : [[path, item]];
      }),
    );
  const previous = before ? flatten(before) : {},
    next = effective ? flatten(effective) : {};
  const changes = before
    ? Object.entries(next).filter(
        ([key, item]) => JSON.stringify(previous[key]) !== JSON.stringify(item),
      )
    : [];
  const profiles = Array.isArray(value.profiles) ? value.profiles : [];
  return (
    <View style={{ marginVertical: spacing.md }}>
      {typeof value.count === "number" && (
        <Copy>
          Create {value.count} empires · population {String(value.current)} →{" "}
          {Number(value.current) + value.count} / {String(value.limit)} ·{" "}
          {value.active ? "active" : "paused"}
        </Copy>
      )}
      {typeof value.affectedCount === "number" && (
        <Copy>{value.affectedCount} empires affected</Copy>
      )}
      {typeof value.actionReceipts === "number" && <>
        <Copy>Eligible for deletion: {value.actionReceipts} action receipts and {String(value.completedOutbox)} completed outbox rows.</Copy>
        <Copy dim>Action receipts before {time(String(value.actionBefore))}. Completed outbox before {time(String(value.completedOutboxBefore))}. Outbox scope: {String(value.outboxScope)}. Maximum {String(value.limitPerTable)} rows per table.</Copy>
        {!!value.batchFull && <Copy dim>This batch reaches the limit. Additional old records may remain.</Copy>}
      </>}
      {typeof value.villageCount === "number" && (
        <Copy>
          {value.villageCount} villages retained · future decisions stop ·
          committed gameplay continues
        </Copy>
      )}
      {profiles.map((profile, index) => {
        const config =
          isRecord(profile) &&
          isRecord(profile.effective) &&
          isRecord(profile.effective.config)
            ? profile.effective.config
            : null;
        return config ? (
          <View key={index} style={{ marginVertical: spacing.sm }}>
            <Copy>
              Mix entry {index + 1} · weight {String(profile.weight)} ·{" "}
              {String(config.mode)}
            </Copy>
            <JsonView title="Resolved entry configuration" value={config} />
          </View>
        ) : null;
      })}
      {effective && (
        <Copy>
          Mode: {String(effective.mode)}
          {isRecord(effective.behavior)
            ? ` · ${String(effective.behavior.archetype)}`
            : ""}
        </Copy>
      )}
      {before && (
        <>
          <Copy>{changes.length} effective fields change</Copy>
          {changes.slice(0, 24).map(([key, item]) => (
            <Text key={key} selectable style={styles.small}>
              {key}: {JSON.stringify(previous[key]) ?? "unset"} →{" "}
              {JSON.stringify(item)}
            </Text>
          ))}
          {changes.length > 24 && (
            <Copy dim>
              {changes.length - 24} more changes in the full preview.
            </Copy>
          )}
        </>
      )}
      <JsonView
        title="Full validated preview, provenance, and impacts"
        value={value}
      />
    </View>
  );
}
function useTask() {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<unknown>(null),
    [success, setSuccess] = useState("");
  return {
    busy,
    error,
    success,
    run: async <T,>(
      task: () => Promise<T>,
      message = "Changes saved.",
      write = true,
    ): Promise<T | undefined> => {
      setBusy(true);
      setError(null);
      setSuccess("");
      try {
        const result = await task();
        setSuccess(message);
        if (write) await qc.invalidateQueries({ queryKey: ["admin"] });
        return result;
      } catch (e) {
        setError(e);
        if (write) void qc.invalidateQueries({ queryKey: ["admin"] });
        return undefined;
      } finally {
        setBusy(false);
      }
    },
  };
}
function TaskNote({ task }: { task: ReturnType<typeof useTask> }) {
  return (
    <>
      <ErrorNote error={task.error} />
      {task.success ? (
        <View accessibilityRole="alert" style={styles.notice}>
          <Copy>{task.success}</Copy>
        </View>
      ) : null}
    </>
  );
}
function ConfirmAction({
  title,
  description,
  path,
  body,
  method = "POST",
  danger = false,
  disabled = false,
  onDone,
}: {
  title: string;
  description: string;
  path: string;
  body: unknown;
  method?: string;
  danger?: boolean;
  disabled?: boolean;
  onDone?: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const task = useTask();
  return (
    <View style={{ marginVertical: spacing.sm }}>
      <Button
        title={title}
        danger={danger}
        disabled={disabled || task.busy}
        onPress={() => setConfirming(true)}
      />
      {confirming && (
        <View style={styles.notice}>
          <Heading>Confirm {title.toLowerCase()}</Heading>
          <Copy>{description}</Copy>
          <View style={[styles.row, { marginTop: spacing.md }]}>
            <Button
              title={`Confirm ${title.toLowerCase()}`}
              danger={danger}
              disabled={disabled}
              loading={task.busy}
              onPress={() =>
                void task
                  .run(() => adminApi.write(path, body, method))
                  .then((result) => {
                    if (result !== undefined) {
                      setConfirming(false);
                      onDone?.();
                    }
                  })
              }
            />
            <Button
              title="Cancel"
              disabled={task.busy}
              onPress={() => setConfirming(false)}
            />
          </View>
        </View>
      )}
      <TaskNote task={task} />
    </View>
  );
}
/** Preview and commit share one immutable body; editing remounts this component via its key. */
function ReviewAction({
  title,
  previewPath,
  path,
  body,
  previewBody,
  method = "POST",
  description,
  disabledReason,
  danger = false,
}: {
  title: string;
  previewPath: string;
  path: string;
  body: unknown;
  previewBody?: unknown;
  method?: string;
  description: string;
  disabledReason?: string;
  danger?: boolean;
}) {
  const task = useTask();
  const [preview, setPreview] = useState<unknown>(undefined),
    [applied, setApplied] = useState<unknown>(undefined),
    [done, setDone] = useState(false);
  return (
    <View>
      <Button
        title={`Preview ${title.toLowerCase()}`}
        disabled={!!disabledReason || done}
        loading={task.busy}
        onPress={() => {
          setPreview(undefined);
          void task
            .run(
              () => adminApi.write(previewPath, previewBody ?? body),
              "Preview validated by the server.",
              false,
            )
            .then(setPreview);
        }}
      />
      {disabledReason && <Text style={styles.small}>{disabledReason}</Text>}
      <TaskNote task={task} />
      {preview !== undefined && !done && (
        <View style={styles.notice}>
          <Heading>Review before applying</Heading>
          <Copy>{description}</Copy>
          <PreviewSummary value={preview} />
          <Button
            title={`Confirm ${title.toLowerCase()}`}
            danger={danger}
            disabled={!!disabledReason}
            loading={task.busy}
            onPress={() =>
              void task
                .run(
                  () => adminApi.write(path, body, method),
                  `${title} completed.`,
                )
                .then((result) => {
                  if (result !== undefined) {
                    setApplied(result);
                    setDone(true);
                    setPreview(undefined);
                  } else setPreview(undefined);
                })
            }
          />
        </View>
      )}
      {done && (
        <>
          <JsonView title="Completed change result" value={applied} />
          <Copy dim>Edit the form or refresh to prepare another change.</Copy>
        </>
      )}
    </View>
  );
}
function parsePatch(raw: string): { value?: BotConfigPatch; error?: string } {
  try {
    const result = botConfigPatchSchema.safeParse(JSON.parse(raw));
    return result.success
      ? { value: result.data }
      : {
          error: result.error.issues
            .map(
              (issue) =>
                `${issue.path.join(".") || "config"}: ${issue.message}`,
            )
            .join("\n"),
        };
  } catch (e) {
    return {
      error: `Invalid JSON: ${e instanceof Error ? e.message : "Expected an object"}`,
    };
  }
}
function Numeric({
  title,
  value,
  onChange,
  hint,
}: {
  title: string;
  value: number | null | undefined;
  onChange: (v: number | undefined | null) => void;
  hint?: string;
}) {
  const [draft, setDraft] = useState(
    value === null ? "null" : value === undefined ? "" : String(value),
  );
  useEffect(
    () =>
      setDraft(
        value === null ? "null" : value === undefined ? "" : String(value),
      ),
    [value],
  );
  return (
    <View style={{ minWidth: 180, flexGrow: 1, flexBasis: 210 }}>
      <Field
        title={title}
        value={draft}
        hint={hint}
        onChange={(text) => {
          setDraft(text);
          if (text === "") onChange(undefined);
          else if (text === "null") onChange(null);
          else if (text.trim() && Number.isFinite(Number(text)))
            onChange(Number(text));
          else onChange(text as unknown as number);
        }}
      />
    </View>
  );
}
type ActivityWindow = NonNullable<NonNullable<BotConfigPatch["activity"]>["windows"]>[number];
function WindowTime({ title, minute, onChange }: {
  title: string; minute: number; onChange: (minute: number) => void;
}) {
  const format = (value: number) => `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;
  const [draft, setDraft] = useState(format(minute));
  useEffect(() => setDraft(format(minute)), [minute]);
  return <Field title={title} value={draft} hint="UTC, HH:MM (24:00 allowed for end)" onChange={(value) => {
    setDraft(value);
    const match = /^(\d{2}):([0-5]\d)$/.exec(value);
    onChange(match ? Number(match[1]) * 60 + Number(match[2]) : value as unknown as number);
  }} />;
}
function ActivityWindows({ windows, inherited, onChange }: {
  windows: ActivityWindow[]; inherited: boolean;
  onChange: (windows: ActivityWindow[] | undefined) => void;
}) {
  const update = (index: number, patch: Partial<ActivityWindow>) =>
    onChange(windows.map((window, i) => i === index ? { ...window, ...patch } : window));
  return <View>
    <Heading>Activity windows (UTC)</Heading>
    <Copy dim>{inherited ? "Windows inherit from earlier configuration layers; the baseline is shown below." : "These windows replace inherited windows."} Select weekdays and a start and end time. Split overnight schedules into two windows at midnight.</Copy>
    {windows.map((window, index) => <View key={index} style={styles.notice}>
      <Copy>Window {index + 1}</Copy>
      <View style={styles.row}>
        {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((day, value) => <Pressable
          key={day} accessibilityRole="checkbox" accessibilityLabel={`Window ${index + 1}: ${day}`}
          accessibilityState={{ checked: window.days.includes(value) }}
          style={[styles.chip, window.days.includes(value) && { backgroundColor: colors.blue }]}
          onPress={() => update(index, { days: window.days.includes(value)
            ? window.days.filter((item) => item !== value) : [...window.days, value].sort() })}>
          <Text style={styles.text}>{day}</Text>
        </Pressable>)}
      </View>
      <WindowTime title={`Window ${index + 1} start`} minute={window.startMinute} onChange={(startMinute) => update(index, { startMinute })} />
      <WindowTime title={`Window ${index + 1} end`} minute={window.endMinute} onChange={(endMinute) => update(index, { endMinute })} />
      <Button title={`Remove window ${index + 1}`} onPress={() => onChange(windows.filter((_, i) => i !== index))} />
    </View>)}
    {windows.length === 0 && <Copy dim>Unpaused empires need at least one activity window.</Copy>}
    <View style={styles.row}>
      <Button title="Add activity window" disabled={windows.length >= 64} onPress={() => onChange([...windows, { days: [0, 1, 2, 3, 4, 5, 6], startMinute: 540, endMinute: 1020 }])} />
      <Button title="Active all week" onPress={() => onChange([{ days: [0, 1, 2, 3, 4, 5, 6], startMinute: 0, endMinute: 1440 }])} />
      <Button title="Inherit windows" disabled={inherited} onPress={() => onChange(undefined)} />
    </View>
  </View>;
}
function ConfigEditor({
  raw,
  onChange,
  catalog,
  kind,
}: {
  raw: string;
  onChange: (value: string) => void;
  catalog: BotCatalog;
  kind?: "BEHAVIOR" | "RULES";
}) {
  const parsed = parsePatch(raw);
  const [lastValid, setLastValid] = useState<BotConfigPatch>(
    parsed.value ?? {},
  );
  useEffect(() => {
    const next = parsePatch(raw).value;
    if (next) setLastValid(next);
  }, [raw]);
  const config = parsed.value ?? lastValid;
  const [section, setSection] = useState("presets");
  // Keep the rest of a draft when one numeric field is temporarily invalid.
  function setPart(part: string, key: string, value: unknown) {
    let draft: Record<string, unknown> = config;
    try {
      const candidate = JSON.parse(raw);
      if (
        candidate &&
        typeof candidate === "object" &&
        !Array.isArray(candidate)
      )
        draft = candidate;
    } catch {
      /* JSON editor reports the parse failure. */
    }
    const old = draft[part];
    onChange(
      json({
        ...draft,
        [part]: {
          ...(old && typeof old === "object" && !Array.isArray(old) ? old : {}),
          [key]: value,
        },
      }),
    );
  }
  const sections = [
    "presets",
    ...(kind !== "RULES" ? ["behavior"] : []),
    ...(kind !== "BEHAVIOR" ? ["mechanics"] : []),
    ...(!kind ? ["activity", "engagement", "randomness"] : []),
    "advanced",
  ];
  return (
    <View>
      <Choices
        value={section}
        options={sections.map((value) => ({ value, title: label(value) }))}
        onChange={setSection}
      />
      {section === "presets" && (
        <View>
          {kind !== "RULES" && (
            <>
              <Copy dim>
                Behavior templates change personality and priorities.
              </Copy>
              <View style={styles.row}>
                {Object.entries(catalog.archetypes).map(([name, behavior]) => (
                  <Button
                    key={name}
                    title={label(name)}
                    onPress={() => onChange(json({ ...config, behavior }))}
                  />
                ))}
              </View>
            </>
          )}
          {kind !== "BEHAVIOR" && (
            <>
              <Copy dim>
                Development presets affect production, construction, and
                recruitment. Movement, costs, capacity, and combat remain
                separately configurable.
              </Copy>
              <View style={styles.row}>
                {Object.entries(catalog.rulePresets).map(([name, preset]) => (
                  <Button
                    key={name}
                    title={label(name)}
                    onPress={() => {
                      const {
                        mode: _mode,
                        developmentSpeed: _speed,
                        mechanics: _mechanics,
                        ...rest
                      } = config;
                      onChange(json({ ...rest, ...preset }));
                    }}
                  />
                ))}
              </View>
            </>
          )}
          <Copy dim>
            Empty fields inherit from the previous layer. Presets overwrite the
            corresponding section; all changes require server validation.
          </Copy>
        </View>
      )}
      {section === "behavior" && (
        <>
          <Choices
            value={config.behavior?.archetype ?? ""}
            options={Object.keys(catalog.archetypes).map((value) => ({
              value,
              title: label(value),
            }))}
            onChange={(value) => setPart("behavior", "archetype", value)}
          />
          <View style={styles.row}>
            {Object.entries(catalog.defaults.behavior)
              .filter(([, value]) => typeof value === "number")
              .map(([key]) => (
                <Numeric
                  key={key}
                  title={label(key)}
                  value={
                    (config.behavior as Record<string, number> | undefined)?.[
                      key
                    ]
                  }
                  onChange={(value) => setPart("behavior", key, value)}
                  hint={
                    key === "reserves"
                      ? "0–0.8"
                      : key === "maxLossFraction"
                        ? "0–0.75"
                        : "0–1; blank inherits"
                  }
                />
              ))}
          </View>
          {(["spending", "weights", "militaryComposition"] as const).map(
            (group) => (
              <View key={group}>
                <Heading>{label(group)}</Heading>
                <View style={styles.row}>
                  {Object.keys(catalog.defaults.behavior[group]).map((key) => (
                    <Numeric
                      key={key}
                      title={label(key)}
                      value={
                        (
                          config.behavior?.[group] as
                            | Record<string, number>
                            | undefined
                        )?.[key]
                      }
                      onChange={(value) =>
                        setPart("behavior", group, {
                          ...config.behavior?.[group],
                          [key]: value,
                        })
                      }
                      hint={
                        group === "spending" ? "Shares must sum to 1" : "0–10"
                      }
                    />
                  ))}
                </View>
              </View>
            ),
          )}
        </>
      )}
      {section === "mechanics" && (
        <>
          <Choices
            value={config.mode ?? ""}
            options={[
              { value: "human-equivalent", title: "Human equivalent" },
              { value: "custom", title: "Custom mechanics" },
            ]}
            onChange={(value) => onChange(json({ ...config, mode: value }))}
          />
          <Copy dim>
            Multipliers combine with world speed. Human equivalent mode requires
            ordinary human mechanics. Null training queue limit means unbounded.
          </Copy>
          <View style={styles.row}>
            {Object.entries(catalog.mechanics).map(([key, bounds]) => (
              <Numeric
                key={key}
                title={label(key)}
                value={
                  (
                    config.mechanics as
                      | Record<string, number | null>
                      | undefined
                  )?.[key]
                }
                onChange={(value) => setPart("mechanics", key, value)}
                hint={`${bounds.min}–${bounds.max}${bounds.integer ? "; integer" : ""}; baseline ${bounds.baseline ?? "null"}`}
              />
            ))}
          </View>
        </>
      )}
      {section === "activity" && (
        <>
          <Toggle
            title="Pause activity in this config"
            value={config.activity?.paused ?? catalog.defaults.activity.paused}
            onChange={(value) => setPart("activity", "paused", value)}
          />
          <View style={styles.row}>
            {[
              "intervalSeconds",
              "urgentDebounceSeconds",
              "maxActionsPerDecision",
              "planningVillageLimit",
            ].map((key) => (
              <Numeric
                key={key}
                title={label(key)}
                value={
                  (config.activity as Record<string, number> | undefined)?.[key]
                }
                onChange={(value) => setPart("activity", key, value)}
                hint={({ intervalSeconds: "15-3600 seconds", urgentDebounceSeconds: "2-60 seconds", maxActionsPerDecision: "1-5 actions", planningVillageLimit: "1-200 villages" } as Record<string, string>)[key] + "; integer; blank inherits"}
              />
            ))}
          </View>
          <ActivityWindows
            windows={config.activity?.windows ?? catalog.defaults.activity.windows}
            inherited={!config.activity?.windows}
            onChange={(windows) => setPart("activity", "windows", windows)}
          />
        </>
      )}
      {section === "engagement" && (
        <>
          <Copy dim>
            Target choices remain subject to world policy, protection, and human
            opt-in.
          </Copy>
          {["neutral", "bot", "human"].map((target) => (
            <Toggle
              key={target}
              title={`Allow ${target} targets`}
              value={(
                config.engagement?.targetClasses ??
                catalog.defaults.engagement.targetClasses
              ).includes(target as "neutral" | "bot" | "human")}
              onChange={(enabled) => {
                const previous =
                  config.engagement?.targetClasses ??
                  catalog.defaults.engagement.targetClasses;
                setPart(
                  "engagement",
                  "targetClasses",
                  enabled
                    ? [...previous, target]
                    : previous.filter((value) => value !== target),
                );
              }}
            />
          ))}
          {["humanOptInRequired", "alliances", "events"].map((key) => (
            <Toggle
              key={key}
              title={key === "events" ? "Participate in world events" : label(key)}
              value={Boolean(
                (config.engagement as Record<string, unknown> | undefined)?.[
                  key
                ] ??
                  (catalog.defaults.engagement as Record<string, unknown>)[key],
              )}
              onChange={(value) => setPart("engagement", key, value)}
            />
          ))}
          <Copy dim>Bot chat is disabled because it is not supported.</Copy>
          <Numeric
            title="Human grace hours"
            value={config.engagement?.humanGraceHours}
            onChange={(value) =>
              setPart("engagement", "humanGraceHours", value)
            }
            hint="0–8760 hours; world minimum applies"
          />
        </>
      )}
      {section === "randomness" && (
        <>
          <Field
            title="Config seed"
            value={config.randomness?.seed ?? ""}
            onChange={(value) =>
              setPart("randomness", "seed", value || undefined)
            }
            hint="Spawn also gives each empire its own deterministic seed."
          />
          <View style={styles.row}>
            {["intensity", "scheduleJitter", "personalityVariation"].map(
              (key) => (
                <Numeric
                  key={key}
                  title={label(key)}
                  value={
                    (config.randomness as Record<string, number> | undefined)?.[
                      key
                    ]
                  }
                  onChange={(value) => setPart("randomness", key, value)}
                  hint="0–0.25; blank inherits"
                />
              ),
            )}
          </View>
        </>
      )}
      {section === "advanced" && (
        <Field
          title="Advanced config patch (JSON)"
          multiline
          value={raw}
          onChange={onChange}
          hint="Strict schema: unknown fields are rejected. Research and absolute rate overrides are unsupported."
        />
      )}
      {parsed.error && <ErrorNote error={new Error(parsed.error)} />}
      <JsonView title="Config patch to submit" value={parsed.value ?? raw} />
    </View>
  );
}
function AssignmentFields({
  assignment,
  onChange,
  profiles,
  cohorts,
  keepUnspecified = false,
}: {
  assignment: BotAssignment;
  onChange: (value: BotAssignment) => void;
  profiles: BotProfile[];
  cohorts: BotCohort[];
  keepUnspecified?: boolean;
}) {
  return (
    <View>
      {(["BEHAVIOR", "RULES"] as const).map((kind) => {
        const key = kind === "BEHAVIOR" ? "behaviorProfileId" : "ruleProfileId";
        return (
          <View key={kind}>
            <Copy dim>{label(kind)} profile version</Copy>
            <Choices
              value={
                assignment[key] === undefined && keepUnspecified
                  ? "__keep__"
                  : (assignment[key] ?? "")
              }
              options={[
                ...(keepUnspecified
                  ? [{ value: "__keep__", title: "Keep current assignment" }]
                  : []),
                { value: "", title: "No profile" },
                ...profiles
                  .filter((p) => p.kind === kind)
                  .map((p) => ({
                    value: p.id,
                    title: `${p.name} · v${p.version}`,
                  })),
              ]}
              onChange={(value) =>
                onChange({
                  ...assignment,
                  [key]: value === "__keep__" ? undefined : value || null,
                })
              }
            />
            <Field
              title={`${label(kind)} profile ID`}
              value={assignment[key] ?? ""}
              onChange={(value) =>
                onChange({ ...assignment, [key]: value.trim() || null })
              }
              hint="Paste a version ID if it is not in this page of the catalog."
            />
          </View>
        );
      })}
      <Copy dim>Cohort</Copy>
      <Choices
        value={
          assignment.cohortId === undefined && keepUnspecified
            ? "__keep__"
            : (assignment.cohortId ?? "")
        }
        options={[
          ...(keepUnspecified
            ? [{ value: "__keep__", title: "Keep current cohort" }]
            : []),
          { value: "", title: "No cohort" },
          ...cohorts.map((c) => ({ value: c.id, title: c.name })),
        ]}
        onChange={(value) =>
          onChange({
            ...assignment,
            cohortId: value === "__keep__" ? undefined : value || null,
          })
        }
      />
      <Field
        title="Cohort ID"
        value={assignment.cohortId ?? ""}
        onChange={(value) =>
          onChange({ ...assignment, cohortId: value.trim() || null })
        }
      />
      <Copy dim>
        Precedence: product defaults → world defaults → behavior profile → rule
        profile → cohort → individual override.
      </Copy>
    </View>
  );
}
type Context = {
  worldId: string;
  worldName: string;
  catalog: BotCatalog;
  profiles: BotProfile[];
  cohorts: BotCohort[];
};

export default function AdminBotsScreen() {
  const worlds = useWorlds(),
    catalog = useQuery({
      queryKey: ["admin", "catalog"],
      queryFn: adminApi.catalog,
    });
  const [chosenWorld, setWorld] = useState(""),
    [tab, setTab] = useState("overview");
  const worldId =
    chosenWorld ||
    worlds.data?.worlds.find((w) => w.active)?.id ||
    worlds.data?.worlds[0]?.id ||
    "";
  const world = worlds.data?.worlds.find((w) => w.id === worldId);
  const profiles = useQuery({
    queryKey: ["admin", "profiles", 0],
    queryFn: () => adminApi.profiles(),
  });
  const cohorts = useQuery({
    queryKey: ["admin", "cohorts", worldId, 0],
    queryFn: () => adminApi.cohorts(worldId),
    enabled: !!worldId,
  });
  const context =
    catalog.data && world
      ? {
          worldId,
          worldName: world.name,
          catalog: catalog.data,
          profiles: profiles.data?.profiles ?? [],
          cohorts: cohorts.data?.cohorts ?? [],
        }
      : null;
  return (
    <ScrollView
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.row}>
        <Button
          title="Back to game"
          onPress={() => router.replace("/(game)/profile")}
        />
      </View>
      <Card>
        <Text
          style={{
            color: colors.text,
            fontSize: 26,
            fontWeight: "700",
            marginBottom: spacing.sm,
          }}
        >
          Computer empires
        </Text>
        <Copy dim>
          Manage population, inspect decisions, and review configuration
          changes.
        </Copy>
        <DataState query={worlds} />
        <Choices
          value={worldId}
          options={(worlds.data?.worlds ?? []).map((w) => ({
            value: w.id,
            title: `${w.name} · ${w.speed}×`,
          }))}
          onChange={setWorld}
        />
        {worlds.data?.worlds.length === 0 && (
          <Copy>No worlds are available.</Copy>
        )}
        <Choices
          value={tab}
          options={[
            "overview",
            "population",
            "spawn",
            "profiles",
            "cohorts",
            "world settings",
          ].map((value) => ({ value, title: label(value) }))}
          onChange={setTab}
        />
      </Card>
      <DataState query={catalog} />
      <DataState query={profiles} />
      {!!worldId && <DataState query={cohorts} />}
      {context && (
        <View key={`${worldId}:${tab}`}>
          {tab === "overview" && <Overview {...context} onTab={setTab} />}
          {tab === "population" && <Population {...context} />}
          {tab === "spawn" && <Spawn {...context} />}
          {tab === "profiles" && <Profiles {...context} />}
          {tab === "cohorts" && <Cohorts {...context} />}
          {tab === "world settings" && <WorldSettings {...context} />}
        </View>
      )}
    </ScrollView>
  );
}
function Overview({
  worldId,
  worldName,
  onTab,
}: Context & { onTab: (tab: string) => void }) {
  const global = useQuery({
    queryKey: ["admin", "global"],
    queryFn: adminApi.global,
  });
  const world = useQuery({
    queryKey: ["admin", "world", worldId],
    queryFn: () => adminApi.world(worldId),
  });
  const operations = useQuery({
    queryKey: ["admin", "operations", worldId],
    queryFn: () => adminApi.operations(worldId),
    refetchInterval: 15000,
  });
  const [cleanupLimit, setCleanupLimit] = useState<number | null | undefined>(100),
    [includeGlobalOutbox, setIncludeGlobalOutbox] = useState(false);
  const cleanupBody = { worldId, limit: cleanupLimit, includeGlobalOutbox };
  const lag = (ms: number | null) => ms === null ? "None" : `${Math.floor(ms / 1000)} seconds`;
  return (
    <>
      <Card>
        <Heading>Decision controls</Heading>
        <Copy dim>
          Stopping decisions preserves villages, troops, and history. Already
          committed construction, recruitment, commands, and shipments continue.
        </Copy>
        <DataState query={global} />
        {global.data && (
          <>
            <Copy>
              Global execution: {global.data.enabled ? "ENABLED" : "STOPPED"}
            </Copy>
            <ConfirmAction
              key={String(global.data.enabled)}
              title={
                global.data.enabled
                  ? "Stop all bot decisions"
                  : "Enable global decisions"
              }
              description={`${global.data.enabled ? "Stop" : "Enable"} future bot decisions in every world. World controls and individual statuses still apply.`}
              danger={global.data.enabled}
              path="/admin/bots/global"
              method="PATCH"
              body={{ enabled: !global.data.enabled }}
            />
          </>
        )}
        <DataState query={world} />
        {world.data && (
          <>
            <Copy>
              {worldName}: {world.data.settings.enabled ? "ENABLED" : "STOPPED"}
            </Copy>
            {world.data.settings.enabled && (
              <ReviewAction
                key={world.data.revision}
                title="Stop this world"
                previewPath={`/admin/worlds/${worldId}/bots/preview`}
                path={`/admin/worlds/${worldId}/bots`}
                method="PATCH"
                body={{
                  settings: { ...world.data.settings, enabled: false },
                  expectedRevision: world.data.revision,
                }}
                danger
                description={`Stop future bot decisions in ${worldName}. Existing game activity continues.`}
              />
            )}
            <Button
              title="Review world controls"
              onPress={() => onTab("world settings")}
            />
          </>
        )}
      </Card>
      <Card>
        <Heading>Population and scheduler</Heading>
        <DataState query={operations} />
        <Button title="Refresh diagnostics" loading={operations.isFetching} onPress={() => void operations.refetch()} />
        {operations.data && (
          <>
            <Copy>{Object.values(operations.data.controllers.byStatus).reduce((sum, count) => sum + count, 0)} computer empires in this world</Copy>
            <Copy dim>
              Whole-world counts, observed {time(operations.data.observedAt)}; refresh every 15 seconds. Global and world stops can explain overdue decisions.
            </Copy>
            <View style={styles.row}>
              {(["ACTIVE", "PAUSED", "RETIRED", "DEFEATED", "ERROR", "REMOVED"] as const).map(
                (status) => (
                  <Text key={status} style={styles.text}>
                    {status}:{" "}
                    {operations.data.controllers.byStatus[status] ?? 0}
                  </Text>
                ),
              )}
            </View>
            <Copy>Due empires: {operations.data.controllers.due}; oldest due lag: {lag(operations.data.controllers.dueLagMs)}</Copy>
            <Copy>Failing empires: {operations.data.controllers.failingControllers}; consecutive failed decisions: {operations.data.controllers.consecutiveFailedDecisions}</Copy>
            <Copy>Rejected actions since {time(operations.data.rejections.since)}: {operations.data.rejections.count}</Copy>
            <JsonView title="Recent rejected action identifiers" value={operations.data.rejections.recent} />
            <Heading>Shared infrastructure (all worlds)</Heading>
            {Object.entries(operations.data.infrastructure.queues).map(([name, queue]) => <View key={name} style={{ marginBottom: spacing.sm }}>
              <Copy>{label(name)} queue: {queue.available ? "Available" : "Metrics unavailable"}</Copy>
              {queue.counts && <Copy dim>{Object.entries(queue.counts).map(([state, count]) => `${label(state)}: ${count}`).join("; ")}</Copy>}
            </View>)}
            <Copy>Pending outbox: {operations.data.infrastructure.outbox.pending}; lag: {lag(operations.data.infrastructure.outbox.lagMs)}; pending with errors: {operations.data.infrastructure.outbox.pendingWithErrors}</Copy>
            <Button
              title="Inspect population"
              onPress={() => onTab("population")}
            />
          </>
        )}
      </Card>
      {operations.data && <Card>
        <Heading>Clean up old operational records</Heading>
        <Copy dim>Delete old receipts in {worldName} in explicit batches. Receipts needed by current decisions stay protected. Actions must be older than {operations.data.retention.actionDays} days; completed outbox rows older than {operations.data.retention.completedOutboxDays} days.</Copy>
        <Numeric title="Maximum records per table" value={cleanupLimit} onChange={setCleanupLimit} hint={`Integer, 1-${operations.data.retention.maxBatch}`} />
        <Toggle title="Also clean completed outbox records across all worlds" value={includeGlobalOutbox} onChange={setIncludeGlobalOutbox} />
        <ReviewAction key={json(cleanupBody)} title="Clean up operational records"
          previewPath="/admin/bot-ops/cleanup/preview" path="/admin/bot-ops/cleanup/apply" body={cleanupBody} danger
          disabledReason={typeof cleanupLimit !== "number" || !Number.isInteger(cleanupLimit) || cleanupLimit < 1 || cleanupLimit > operations.data.retention.maxBatch ? "Enter a valid batch limit." : undefined}
          description={`Permanently remove eligible operational records in ${worldName}${includeGlobalOutbox ? " and completed global outbox rows for every world" : ""}. The server rechecks eligibility at apply time, so actual counts can differ from this preview. Gameplay and audit history are preserved.`} />
      </Card>}
    </>
  );
}
function Spawn(ctx: Context) {
  const [count, setCount] = useState("10"),
    [prefix, setPrefix] = useState("Empire"),
    [seed, setSeed] = useState(""),
    [activate, setActivate] = useState(false);
  const [assignment, setAssignment] = useState<BotAssignment>({}),
    [raw, setRaw] = useState("{}"),
    [mix, setMix] = useState<
      Array<{ name: string; weight: string; assignment: BotAssignment }>
    >([]);
  const parsed = parsePatch(raw),
    complete = { ...assignment, config: parsed.value };
  const body = {
    worldId: ctx.worldId,
    count: Number(count),
    namePrefix: prefix,
    seed,
    activate,
    assignment: complete,
    ...(mix.length
      ? {
          mix: mix.map((entry) => ({
            weight: Number(entry.weight),
            assignment: entry.assignment,
          })),
        }
      : {}),
  };
  const problem =
    parsed.error ||
    (!Number.isInteger(Number(count)) ||
    Number(count) < 1 ||
    Number(count) > 500
      ? "Choose 1–500 empires."
      : !/^[a-zA-Z0-9_ ]{2,12}$/.test(prefix)
        ? "Name prefix must be 2–12 letters, digits, spaces, or underscores."
        : !seed.trim() || seed.length > 100
          ? "Enter a seed of 1–100 characters."
          : mix.some(
                (row) =>
                  !Number.isFinite(Number(row.weight)) ||
                  Number(row.weight) <= 0 ||
                  Number(row.weight) > 100,
              )
            ? "Every mix weight must be above 0 and at most 100."
            : undefined);
  return (
    <Card>
      <Heading>Spawn a population in {ctx.worldName}</Heading>
      <Copy dim>
        New empires use normal starting resources and villages. They start
        paused unless you enable activation below.
      </Copy>
      <View style={styles.row}>
        <View style={{ flex: 1, minWidth: 160 }}>
          <Field title="Empire count" value={count} onChange={setCount} />
        </View>
        <View style={{ flex: 1, minWidth: 160 }}>
          <Field title="Name prefix" value={prefix} onChange={setPrefix} />
        </View>
      </View>
      <Field
        title="Population seed"
        value={seed}
        onChange={setSeed}
        hint="The same seed reproduces mix sampling and personality choices. Spawning again creates additional empires."
      />
      <Toggle
        title="Activate after spawning"
        value={activate}
        onChange={setActivate}
      />
      <AssignmentFields
        assignment={assignment}
        onChange={setAssignment}
        profiles={ctx.profiles}
        cohorts={ctx.cohorts}
      />
      <ConfigEditor raw={raw} onChange={setRaw} catalog={ctx.catalog} />
      <Heading>Optional weighted population mix</Heading>
      <Copy dim>
        Add the current assignment as a mix entry. When entries exist, each new
        empire uses one saved entry; the editor above does not change entries
        already added.
      </Copy>
      {mix.map((entry, index) => (
        <Card key={index}>
          <Copy>
            Entry {index + 1}: {entry.name}
          </Copy>
          <Field
            title={`Entry ${index + 1} weight`}
            value={entry.weight}
            onChange={(weight) =>
              setMix((previous) =>
                previous.map((row, i) =>
                  i === index ? { ...row, weight } : row,
                ),
              )
            }
          />
          <JsonView title="Saved assignment" value={entry.assignment} />
          <Button
            title="Remove entry"
            onPress={() =>
              setMix((previous) => previous.filter((_, i) => i !== index))
            }
          />
        </Card>
      ))}
      <Button
        title="Add current assignment to mix"
        disabled={!parsed.value || mix.length >= 20}
        onPress={() =>
          setMix((previous) => [
            ...previous,
            {
              name: parsed.value?.behavior?.archetype ?? "Inherited behavior",
              weight: "1",
              assignment: JSON.parse(JSON.stringify(complete)),
            },
          ])
        }
      />
      <View style={{ height: spacing.md }} />
      <ReviewAction
        key={json(body)}
        title="Spawn population"
        previewPath="/admin/bots/preview"
        path="/admin/bots/spawn"
        body={body}
        disabledReason={problem}
        description={`Create ${count} new empires in ${ctx.worldName}, ${activate ? "active" : "paused"}. Review world capacity, effective profiles, and starting resources below. If spawning fails partway through, inspect population before retrying.`}
      />
    </Card>
  );
}

function Population(ctx: Context) {
  const [offset, setOffset] = useState(0),
    [status, setStatus] = useState(""),
    [selected, setSelected] = useState<AdminBot[]>([]),
    [detailId, setDetail] = useState("");
  const [bulkConfig, setBulkConfig] = useState(false),
    [assignment, setAssignment] = useState<BotAssignment>({}),
    [raw, setRaw] = useState("{}");
  const [previews, setPreviews] = useState<unknown[] | null>(null),
    [previewKey, setPreviewKey] = useState("");
  const task = useTask();
  const bots = useQuery({
    queryKey: ["admin", "bots", ctx.worldId, offset, status],
    queryFn: () => adminApi.bots(ctx.worldId, offset, status || undefined),
    refetchInterval: 15000,
  });
  const parsed = parsePatch(raw),
    body = {
      worldId: ctx.worldId,
      bots: selected.map((bot) => ({
        id: bot.id,
        expectedVersion: bot.configVersion,
      })),
      assignment: { ...assignment, config: parsed.value },
    };
  const bodyKey = json(body),
    validPreview = previews !== null && previewKey === bodyKey;
  if (detailId)
    return <BotInspector {...ctx} id={detailId} onBack={() => setDetail("")} />;
  return (
    <>
      <Card>
        <Heading>Population</Heading>
        <Choices
          value={status}
          options={[
            { value: "", title: "All statuses" },
            ...["ACTIVE", "PAUSED", "RETIRED", "DEFEATED", "ERROR", "REMOVED"].map(
              (value) => ({ value, title: label(value.toLowerCase()) }),
            ),
          ]}
          onChange={(value) => {
            setStatus(value);
            setOffset(0);
          }}
        />
        <DataState query={bots} />
        <View style={styles.row}>
          <Button
            title="Refresh"
            loading={bots.isFetching}
            onPress={() => void bots.refetch()}
          />
          <Button
            title="Select page"
            disabled={!bots.data?.bots.length}
            onPress={() =>
              setSelected((previous) =>
                [
                  ...previous.filter(
                    (bot) => !bots.data!.bots.some((row) => row.id === bot.id),
                  ),
                  ...bots.data!.bots.filter((bot) => bot.status !== "REMOVED"),
                ].slice(0, 500),
              )
            }
          />
          <Button
            title="Clear selection"
            disabled={!selected.length}
            onPress={() => setSelected([])}
          />
        </View>
        <Copy dim>
          {selected.length} selected across pages (maximum 500). Selection
          stores configuration versions; a concurrent change requires refreshing
          and selecting again.
        </Copy>
      </Card>
      {selected.length > 0 && (
        <Card>
          <Heading>Bulk actions · {selected.length} empires</Heading>
          <JsonView
            title="Selected empires"
            value={selected.map((bot) => ({
              id: bot.id,
              name: bot.player?.name,
              version: bot.configVersion,
            }))}
          />
          <View style={styles.row}>
            {["ACTIVE", "PAUSED", "RETIRED"].map((next) => (
              <ConfirmAction
                key={`${next}:${selected.map((b) => b.id).join()}`}
                title={
                  next === "ACTIVE"
                    ? "Activate selected"
                    : next === "PAUSED"
                      ? "Pause selected"
                      : "Retire selected"
                }
                description={`Set ${selected.length} selected empires in ${ctx.worldName} to ${next}. ${next === "ACTIVE" ? "Eligible empires can make future decisions if world and global controls permit." : "Future decisions stop. Villages and history remain; committed gameplay continues."}`}
                path="/admin/bots/bulk/status"
                body={{
                  worldId: ctx.worldId,
                  botIds: selected.map((b) => b.id),
                  status: next,
                }}
                danger={next === "RETIRED"}
                onDone={() => setSelected([])}
              />
            ))}
          </View>
          <Toggle
            title="Edit selected configurations"
            value={bulkConfig}
            onChange={setBulkConfig}
          />
          {bulkConfig && (
            <>
              <Copy dim>
                The config below replaces each selected empire’s individual
                override. Unspecified assignment IDs are kept. Select “No
                profile” or “No cohort” to detach an assignment.
              </Copy>
              <AssignmentFields
                keepUnspecified
                assignment={assignment}
                onChange={setAssignment}
                profiles={ctx.profiles}
                cohorts={ctx.cohorts}
              />
              <ConfigEditor raw={raw} onChange={setRaw} catalog={ctx.catalog} />
              <Button
                title="Preview every selected empire"
                disabled={!!parsed.error}
                loading={task.busy}
                onPress={() => {
                  setPreviews(null);
                  void task
                    .run(
                      async () => {
                        const results: unknown[] = [];
                        for (const bot of selected)
                          results.push(
                            await adminApi.write(
                              `/admin/bots/${bot.id}/config/preview`,
                              {
                                worldId: ctx.worldId,
                                expectedVersion: bot.configVersion,
                                assignment: body.assignment,
                              },
                            ),
                          );
                        return results;
                      },
                      "All selected configurations validated.",
                      false,
                    )
                    .then((result) => {
                      if (result) {
                        setPreviews(result);
                        setPreviewKey(bodyKey);
                      }
                    });
                }}
              />
              {validPreview && (
                <>
                  <JsonView title="Per-empire impacts" value={previews} open />
                  <ConfirmAction
                    title="Apply bulk configuration"
                    description={`Replace individual config overrides for ${selected.length} selected empires in ${ctx.worldName}. The server rejects the whole batch if a stored version changed.`}
                    path="/admin/bots/bulk/config"
                    body={body}
                    onDone={() => {
                      setSelected([]);
                      setPreviews(null);
                    }}
                  />
                </>
              )}
              <TaskNote task={task} />
            </>
          )}
        </Card>
      )}
      {bots.data?.bots.map((bot) => {
        const checked = selected.some((row) => row.id === bot.id),
          overdue = Math.max(
            0,
            Math.floor(
              (Date.now() - new Date(bot.nextDecisionAt).getTime()) / 1000,
            ),
          );
        return (
          <Card key={bot.id}>
            <Row>
              <View style={{ flex: 1 }}>
                <Heading>{bot.player?.name ?? bot.id}</Heading>
                <Text
                  style={{
                    color:
                      bot.status === "ACTIVE"
                        ? colors.green
                        : bot.status === "ERROR"
                          ? colors.red
                          : colors.textDim,
                  }}
                >
                  {bot.status} · config v{bot.configVersion}
                </Text>
              </View>
              <Switch
                accessibilityLabel={`Select ${bot.player?.name ?? bot.id}`}
                disabled={bot.status === "REMOVED"}
                value={checked}
                onValueChange={(enabled) =>
                  setSelected((previous) =>
                    enabled
                      ? [...previous, bot].slice(0, 500)
                      : previous.filter((row) => row.id !== bot.id),
                  )
                }
              />
            </Row>
            <Copy dim>
              {bot.player?._count.villages ?? "?"} villages ·{" "}
              {bot.player?.points ?? "?"} points ·{" "}
              {bot.effectiveConfig?.behavior?.archetype ?? "Inherited behavior"}
            </Copy>
            <Copy dim>Last decision: {time(bot.lastDecisionAt)}</Copy>
            <Copy dim>
              Next: {time(bot.nextDecisionAt)}
              {bot.status === "ACTIVE" && overdue > 0
                ? ` · ${overdue}s overdue`
                : ""}
            </Copy>
            {bot.lastError && (
              <ErrorNote
                error={
                  new Error(`${bot.failureCount} failures: ${bot.lastError}`)
                }
              />
            )}
            <View style={{ marginTop: spacing.sm }}>
              <Button
                title="Inspect and configure"
                onPress={() => setDetail(bot.id)}
              />
            </View>
          </Card>
        );
      })}
      {bots.data?.bots.length === 0 && (
        <Card>
          <Copy>No empires match this filter.</Copy>
        </Card>
      )}
      {bots.data && (
        <View style={styles.row}>
          <Button
            title="Previous page"
            disabled={offset === 0}
            onPress={() => setOffset(Math.max(0, offset - 50))}
          />
          <Copy>
            {bots.data.total ? offset + 1 : 0}–{offset + bots.data.bots.length}{" "}
            of {bots.data.total}
          </Copy>
          <Button
            title="Next page"
            disabled={offset + 50 >= bots.data.total}
            onPress={() => setOffset(offset + 50)}
          />
        </View>
      )}
    </>
  );
}
function EffectiveView({
  effective,
  actual,
}: {
  effective: EffectiveBotConfig;
  actual?: AdminBot["effectiveConfig"];
}) {
  return (
    <>
      <Heading>Effective settings and provenance</Heading>
      <Copy dim>
        Revision {effective.revision}. Each path lists the layer that supplied
        its value.
      </Copy>
      <JsonView title="Resolved configuration" value={effective.config} />
      <JsonView
        title="Field-by-field provenance"
        value={effective.provenance}
      />
      {actual && (
        <JsonView title="Persisted runtime configuration" value={actual} />
      )}
    </>
  );
}
function RemoveAutomation({ worldId, bot }: { worldId: string; bot: AdminBot }) {
  const task = useTask();
  const [preview, setPreview] = useState<{ expectedVersion: number; confirmationToken: string }>();
  if (bot.status === "REMOVED") return <Copy dim>Automation permanently removed. Assets and history remain; this empire cannot be reactivated.</Copy>;
  return <View style={{ marginTop: spacing.md }}>
    <Button title="Preview permanent automation removal" disabled={task.busy} loading={task.busy}
      onPress={() => {
        setPreview(undefined);
        void task.run(() => adminApi.write<{ expectedVersion: number; confirmationToken: string }>(
          `/admin/bots/${bot.id}/removal/preview`, { worldId }), "Removal preview ready.", false).then(setPreview);
      }} />
    <TaskNote task={task} />
    {preview && <View style={styles.notice}>
      <Heading>Permanently remove automation</Heading>
      <Copy>This cannot be undone. The empire can never resume bot decisions. Villages, assets, identity, and history remain with ordinary future mechanics; committed gameplay continues.</Copy>
      <JsonView title="Server removal preview" value={preview} />
      <View style={styles.row}>
        <Button title="Confirm permanent removal" danger loading={task.busy} onPress={() => {
          const body = { worldId, expectedVersion: preview.expectedVersion, confirmationToken: preview.confirmationToken, confirm: true };
          void task.run(() => adminApi.write(`/admin/bots/${bot.id}/removal`, body), "Automation permanently removed.").then(() => setPreview(undefined));
        }} />
        <Button title="Cancel removal" disabled={task.busy} onPress={() => setPreview(undefined)} />
      </View>
    </View>}
  </View>;
}
function BotInspector(ctx: Context & { id: string; onBack: () => void }) {
  const [historyOffset, setHistoryOffset] = useState(0);
  const detail = useQuery({
    queryKey: ["admin", "bot", ctx.worldId, ctx.id],
    queryFn: () => adminApi.bot(ctx.worldId, ctx.id),
    refetchInterval: 15000,
  });
  const history = useQuery({
    queryKey: ["admin", "bot-history", ctx.worldId, ctx.id, historyOffset],
    queryFn: () =>
      adminApi.write<{
        history: Array<{
          id: string;
          action: string;
          details: unknown;
          createdAt: string;
        }>;
        total: number;
      }>(
        `/admin/bots/${ctx.id}/history?worldId=${encodeURIComponent(ctx.worldId)}&limit=50&offset=${historyOffset}`,
        undefined,
        "GET",
      ),
  });
  return (
    <>
      <View style={styles.row}>
        <Button title="Back to population" onPress={ctx.onBack} />
        <Button
          title="Refresh details"
          loading={detail.isFetching}
          onPress={() => {
            void detail.refetch();
            void history.refetch();
          }}
        />
      </View>
      <DataState query={detail} />
      {detail.data && (
        <>
          <Card>
            <Heading>Empire {ctx.id}</Heading>
            <Copy>
              {detail.data.bot.status} · config version{" "}
              {detail.data.bot.configVersion} · decision{" "}
              {detail.data.bot.decisionSequence}
            </Copy>
            <Copy dim>Seed: {detail.data.bot.seed}</Copy>
            <Copy dim>
              Last decision: {time(detail.data.bot.lastDecisionAt)} · Next:{" "}
              {time(detail.data.bot.nextDecisionAt)}
            </Copy>
            {detail.data.bot.lastError && (
              <ErrorNote error={new Error(detail.data.bot.lastError)} />
            )}
            <View style={styles.row}>
              {["ACTIVE", "PAUSED"].map((status) => (
                <ConfirmAction
                  key={`${status}:${detail.data!.bot.status}`}
                  title={
                    status === "ACTIVE" ? "Activate empire" : "Pause empire"
                  }
                  disabled={detail.data!.bot.status === status || detail.data!.bot.status === "REMOVED"}
                  description={`Set this empire in ${ctx.worldName} to ${status}. Existing committed game activity continues.`}
                  path={`/admin/bots/${ctx.id}/status`}
                  body={{ worldId: ctx.worldId, status }}
                />
              ))}
            </View>
            <ReviewAction
              key={`retire:${detail.data.bot.status}`}
              title="Retire empire"
              previewPath={`/admin/bots/${ctx.id}/retirement/preview`}
              previewBody={{ worldId: ctx.worldId }}
              path={`/admin/bots/${ctx.id}/status`}
              body={{ worldId: ctx.worldId, status: "RETIRED" }}
              danger
              disabledReason={
                detail.data.bot.status === "REMOVED"
                  ? "Automation has been permanently removed."
                  : detail.data.bot.status === "RETIRED"
                  ? "This empire is already retired."
                  : undefined
              }
              description="Retirement stops future decisions and returns future mechanics to ordinary rules. Villages, assets, historical records, and already committed game activity remain. Activation can restore automation and the assigned configuration later."
            />
            <RemoveAutomation key={`remove:${detail.data.bot.configVersion}:${detail.data.bot.status}`} worldId={ctx.worldId} bot={detail.data.bot} />
          </Card>
          <Card>
            <EffectiveView
              effective={detail.data.effective}
              actual={detail.data.bot.effectiveConfig}
            />
            <JsonView
              title="Current goals, personality, colony roles, and planner state"
              value={detail.data.bot.state}
              open
            />
          </Card>
          {detail.data.bot.status !== "REMOVED" && <BotConfigForm
            key={`${ctx.id}:${detail.data.bot.configVersion}`}
            {...ctx}
            bot={detail.data.bot}
          />}
          <Card>
            <Heading>Recent actions and rejections</Heading>
            {detail.data.recentActions.length === 0 && (
              <Copy dim>No actions recorded yet.</Copy>
            )}
            {detail.data.recentActions.map((action) => (
              <View
                key={action.id}
                style={{
                  borderBottomWidth: 1,
                  borderBottomColor: colors.border,
                  paddingVertical: spacing.sm,
                }}
              >
                <Copy>
                  {action.kind} · {action.status} · config v
                  {action.configVersion}
                </Copy>
                <Copy dim>{time(action.createdAt)}</Copy>
                {action.reason && (
                  <Text style={{ color: colors.amber }}>{action.reason}</Text>
                )}
                <JsonView
                  title="Action payload and result"
                  value={{ payload: action.payload, result: action.result }}
                />
              </View>
            ))}
          </Card>
          <Card>
            <Heading>Campaigns</Heading>
            {detail.data.campaigns.length === 0 && (
              <Copy dim>No campaigns recorded.</Copy>
            )}
            {detail.data.campaigns.map((campaign) => (
              <View key={campaign.id}>
                <Copy>
                  {campaign.state} · target {campaign.targetVillageId}
                </Copy>
                <Copy dim>Updated {time(campaign.updatedAt)}</Copy>
                <JsonView title="Commitments" value={campaign.commitments} />
              </View>
            ))}
          </Card>
          <Card>
            <Heading>Configuration history</Heading>
            <Copy dim>
              Rollback restores the assignment from before the selected change,
              validates current world policy, and creates an audited change.
            </Copy>
            <DataState query={history} />
            {history.data?.history.length === 0 && (
              <Copy dim>No configuration history recorded.</Copy>
            )}
            {history.data?.history.map((entry) => (
              <View key={entry.id} style={{ marginVertical: spacing.sm }}>
                <Copy>
                  {entry.action} · {time(entry.createdAt)}
                </Copy>
                <JsonView title="Recorded change" value={entry.details} />
                <ReviewAction
                  key={`${entry.id}:${detail.data!.bot.configVersion}`}
                  title="Restore before this change"
                  disabledReason={detail.data!.bot.status === "REMOVED" ? "Automation has been permanently removed." : undefined}
                  description={`Restore the assignment recorded before ${entry.action} on ${time(entry.createdAt)}. Current world rules will be validated.`}
                  previewPath={`/admin/bots/${ctx.id}/config/preview`}
                  previewBody={{
                    worldId: ctx.worldId,
                    expectedVersion: detail.data!.bot.configVersion,
                    assignment:
                      isRecord(entry.details) && isRecord(entry.details.before)
                        ? entry.details.before.assignment
                        : undefined,
                  }}
                  path={`/admin/bots/${ctx.id}/config/rollback`}
                  body={{
                    worldId: ctx.worldId,
                    expectedVersion: detail.data!.bot.configVersion,
                    auditId: entry.id,
                  }}
                />
              </View>
            ))}
            <View style={styles.row}>
              <Button
                title="Newer changes"
                disabled={historyOffset === 0}
                onPress={() =>
                  setHistoryOffset(Math.max(0, historyOffset - 50))
                }
              />
              <Copy>{history.data?.total ?? 0} recorded changes</Copy>
              <Button
                title="Older changes"
                disabled={
                  !history.data || historyOffset + 50 >= history.data.total
                }
                onPress={() => setHistoryOffset(historyOffset + 50)}
              />
            </View>
          </Card>
        </>
      )}
    </>
  );
}
function BotConfigForm(ctx: Context & { bot: AdminBot }) {
  const [assignment, setAssignment] = useState<BotAssignment>({
    behaviorProfileId: ctx.bot.behaviorProfileId,
    ruleProfileId: ctx.bot.ruleProfileId,
    cohortId: ctx.bot.cohortId,
  });
  const [raw, setRaw] = useState(json(ctx.bot.config));
  const parsed = parsePatch(raw);
  const body = {
    worldId: ctx.worldId,
    expectedVersion: ctx.bot.configVersion,
    assignment: { ...assignment, config: parsed.value },
  };
  return (
    <Card>
      <Heading>Individual configuration</Heading>
      <Copy dim>
        Editing version {ctx.bot.configVersion}. The override replaces this
        empire’s current individual config; empty fields inherit. Preview checks
        the complete result against world policy.
      </Copy>
      <AssignmentFields
        assignment={assignment}
        onChange={setAssignment}
        profiles={ctx.profiles}
        cohorts={ctx.cohorts}
      />
      <ConfigEditor raw={raw} onChange={setRaw} catalog={ctx.catalog} />
      <ReviewAction
        key={json(body)}
        title="Apply configuration"
        previewPath={`/admin/bots/${ctx.bot.id}/config/preview`}
        path={`/admin/bots/${ctx.bot.id}/config`}
        method="PATCH"
        body={body}
        disabledReason={parsed.error}
        description="Review the before and effective configurations. The server will reject this change if another administrator changed this empire’s version."
      />
    </Card>
  );
}
function WorldSettings(ctx: Context) {
  const query = useQuery({
    queryKey: ["admin", "world", ctx.worldId],
    queryFn: () => adminApi.world(ctx.worldId),
  });
  return (
    <>
      <DataState query={query} />
      <Button
        title="Reload world settings"
        loading={query.isFetching}
        onPress={() => void query.refetch()}
      />
      {query.data && (
        <WorldSettingsForm
          key={query.data.revision}
          {...ctx}
          initial={query.data.settings}
          revision={query.data.revision}
        />
      )}
    </>
  );
}
function WorldSettingsForm(
  ctx: Context & { initial: WorldBotSettings; revision: string },
) {
  const [settings, setSettings] = useState(ctx.initial),
    [raw, setRaw] = useState(json(ctx.initial.defaults)),
    [advanced, setAdvanced] = useState(false),
    [policyRaw, setPolicyRaw] = useState(json(ctx.initial.policy)),
    [ids, setIds] = useState(ctx.initial.humanOptInPlayerIds.join("\n"));
  const parsed = parsePatch(raw);
  let policy = settings.policy,
    policyError = "";
  try {
    const result = botWorldPolicySchema.safeParse(JSON.parse(policyRaw));
    if (result.success) policy = result.data;
    else
      policyError = result.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("\n");
  } catch {
    policyError = "World policy must be valid JSON.";
  }
  const playerIds = ids.split(/[\s,]+/).filter(Boolean),
    idsError = playerIds.some(
      (id) =>
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          id,
        ),
    )
      ? "Enter valid player UUIDs, separated by spaces, commas, or lines."
      : "";
  const updatePolicy = (key: string, value: unknown) => {
    let draft: unknown = policy;
    try {
      draft = JSON.parse(policyRaw);
    } catch {
      /* Full JSON errors remain visible. */
    }
    const next = {
      ...(draft && typeof draft === "object" && !Array.isArray(draft)
        ? draft
        : policy),
      [key]: value,
    };
    setPolicyRaw(json(next));
  };
  const body = {
    settings: {
      ...settings,
      defaults: parsed.value,
      policy,
      humanOptInPlayerIds: playerIds,
    },
    expectedRevision: ctx.revision,
  };
  return (
    <Card>
      <Heading>{ctx.worldName} · world settings</Heading>
      <Toggle
        title="Enable bot decisions in this world"
        value={settings.enabled}
        onChange={(enabled) => setSettings({ ...settings, enabled })}
      />
      <Copy dim>
        The global decision switch and each empire’s status must also allow
        execution.
      </Copy>
      <Heading>World policy</Heading>
      <Toggle
        title="Policy permits active configurations"
        value={policy.enabled}
        onChange={(value) => updatePolicy("enabled", value)}
      />
      <View style={styles.row}>
        {[
          "maxBots",
          "minIntervalSeconds",
          "maxActionsPerDecision",
          "maxPlanningVillages",
          "maxCombinedDevelopmentRate",
          "humanGraceHours",
        ].map((key) => (
          <Numeric
            key={key}
            title={label(key)}
            value={(policy as unknown as Record<string, number>)[key]}
            onChange={(value) => updatePolicy(key, value)}
            hint={({ maxBots: "0-500 empires; integer", minIntervalSeconds: "15-3600 seconds; integer", maxActionsPerDecision: "1-5 actions; integer", maxPlanningVillages: "1-200 villages; integer", maxCombinedDevelopmentRate: "0.1-100 including world speed", humanGraceHours: "0-8760 hours" } as Record<string, string>)[key]}
          />
        ))}
      </View>
      {["humanOptInRequired", "allowAlliances", "allowEvents"].map(
        (key) => (
          <Toggle
            key={key}
            title={label(key)}
            value={Boolean((policy as unknown as Record<string, unknown>)[key])}
            onChange={(value) => updatePolicy(key, value)}
          />
        ),
      )}
      <Copy dim>Bot chat is disabled because it is not supported.</Copy>
      <Copy dim>Permitted target classes</Copy>
      {["neutral", "bot", "human"].map((target) => (
        <Toggle
          key={target}
          title={label(target)}
          value={policy.allowedTargetClasses.includes(
            target as "neutral" | "bot" | "human",
          )}
          onChange={(enabled) =>
            updatePolicy(
              "allowedTargetClasses",
              enabled
                ? [...policy.allowedTargetClasses, target]
                : policy.allowedTargetClasses.filter(
                    (value) => value !== target,
                  ),
            )
          }
        />
      ))}
      <Copy dim>Permitted rule modes</Copy>
      {["human-equivalent", "custom"].map((mode) => (
        <Toggle
          key={mode}
          title={label(mode)}
          value={policy.allowedModes.includes(
            mode as "human-equivalent" | "custom",
          )}
          onChange={(enabled) =>
            updatePolicy(
              "allowedModes",
              enabled
                ? [...policy.allowedModes, mode]
                : policy.allowedModes.filter((value) => value !== mode),
            )
          }
        />
      ))}
      <Heading>Custom mechanic permissions and bounds</Heading>
      <Copy dim>Disabled mechanics must retain their baseline. Bounds further restrict custom values within the supported ranges. Blank bounds use the supported range. Combined development limits still apply.</Copy>
      {Object.entries(ctx.catalog.mechanics).map(([key, bounds]) => {
        const mechanic = key as keyof typeof ctx.catalog.mechanics;
        const limits = policy.mechanicLimits[mechanic];
        const updateLimit = (bound: "min" | "max", value: number | null | undefined) => {
          let draftLimits = policy.mechanicLimits;
          try {
            const draft = JSON.parse(policyRaw);
            if (isRecord(draft.mechanicLimits)) draftLimits = draft.mechanicLimits;
          } catch { /* Keep schema errors visible. */ }
          updatePolicy("mechanicLimits", { ...draftLimits, [mechanic]: { ...draftLimits[mechanic], [bound]: value } });
        };
        return <View key={key} style={styles.notice}>
          <Toggle title={`Allow custom ${label(key).toLowerCase()}`} value={policy.allowedCustomMechanics.includes(mechanic)}
            onChange={(enabled) => updatePolicy("allowedCustomMechanics", enabled
              ? [...policy.allowedCustomMechanics, mechanic]
              : policy.allowedCustomMechanics.filter((value) => value !== mechanic))} />
          <Copy dim>Supported {bounds.min}-{bounds.max}{bounds.integer ? "; integer values" : ""}; baseline {bounds.baseline ?? "unbounded"}.</Copy>
          <View style={styles.row}>
            <Numeric title={`${label(key)} minimum`} value={limits?.min} onChange={(value) => updateLimit("min", value)} hint="Blank: supported minimum" />
            <Numeric title={`${label(key)} maximum`} value={limits?.max} onChange={(value) => updateLimit("max", value)} hint="Blank: supported maximum" />
          </View>
        </View>;
      })}
      <Copy dim>Defeat handling</Copy>
      <Choices
        value={settings.defeatPolicy}
        options={[
          { value: "defeated", title: "Leave defeated" },
          { value: "respawn", title: "Respawn" },
        ]}
        onChange={(value) =>
          setSettings({
            ...settings,
            defeatPolicy: value as WorldBotSettings["defeatPolicy"],
          })
        }
      />
      <Field
        title="Human players opted into bot engagement"
        value={ids}
        onChange={setIds}
        multiline
        hint="Player IDs only. Protection and grace periods still apply."
      />
      <Heading>Defaults inherited by every empire</Heading>
      <ConfigEditor raw={raw} onChange={setRaw} catalog={ctx.catalog} />
      <Toggle
        title="Advanced world policy"
        value={advanced}
        onChange={setAdvanced}
      />
      {advanced && (
        <Field
          title="Full world policy JSON"
          value={policyRaw}
          onChange={setPolicyRaw}
          multiline
          hint="All policy controls are also available above. Invalid and unknown fields are rejected."
        />
      )}
      {policyError && <ErrorNote error={new Error(policyError)} />}
      {idsError && <ErrorNote error={new Error(idsError)} />}
      <ReviewAction
        key={json(body) + policyRaw}
        title="Apply world settings"
        previewPath={`/admin/worlds/${ctx.worldId}/bots/preview`}
        path={`/admin/worlds/${ctx.worldId}/bots`}
        body={body}
        method="PATCH"
        disabledReason={parsed.error || policyError || idsError || undefined}
        description={`Apply these settings to ${ctx.worldName}. Review affected empires and their resolved configs below. A conflicting world revision or invalid inherited configuration will block the change.`}
      />
    </Card>
  );
}

function ApplyTargets({
  worldId,
  selected,
  onChange,
}: {
  worldId: string;
  selected: AdminBot[];
  onChange: (value: AdminBot[]) => void;
}) {
  const [offset, setOffset] = useState(0),
    [open, setOpen] = useState(false);
  const bots = useQuery({
    queryKey: ["admin", "bots", worldId, offset, ""],
    queryFn: () => adminApi.bots(worldId, offset),
    enabled: open,
  });
  return (
    <View>
      <Toggle
        title={`Apply new profile version to selected empires (${selected.length})`}
        value={open}
        onChange={(enabled) => {
          setOpen(enabled);
          if (!enabled) onChange([]);
        }}
      />
      {open && (
        <>
          <Copy dim>
            Existing empires stay pinned to their current immutable version
            unless selected here. Individual overrides can supersede the new
            profile.
          </Copy>
          <DataState query={bots} />
          {bots.data?.bots.filter((bot) => bot.status !== "REMOVED").map((bot) => (
            <Toggle
              key={bot.id}
              title={`${bot.player?.name ?? bot.id} · v${bot.configVersion}`}
              value={selected.some((row) => row.id === bot.id)}
              onChange={(enabled) =>
                onChange(
                  enabled
                    ? [...selected, bot].slice(0, 500)
                    : selected.filter((row) => row.id !== bot.id),
                )
              }
            />
          ))}
          <View style={styles.row}>
            <Button
              title="Previous empires"
              disabled={offset === 0}
              onPress={() => setOffset(Math.max(0, offset - 50))}
            />
            <Button
              title="Next empires"
              disabled={!bots.data || offset + 50 >= bots.data.total}
              onPress={() => setOffset(offset + 50)}
            />
            <Button
              title="Clear targets"
              disabled={!selected.length}
              onPress={() => onChange([])}
            />
          </View>
        </>
      )}
    </View>
  );
}
function Profiles(ctx: Context) {
  const [offset, setOffset] = useState(0),
    [selected, setSelected] = useState<BotProfile | null>(null),
    [creating, setCreating] = useState(false);
  const query = useQuery({
    queryKey: ["admin", "profiles", offset],
    queryFn: () => adminApi.profiles(offset),
  });
  return (
    <>
      <Card>
        <Heading>Reusable profile library</Heading>
        <Copy dim>
          Behavior profiles define personalities. Rule profiles define
          mechanics. Versions are immutable; applying a new version is an
          explicit choice.
        </Copy>
        <View style={styles.row}>
          <Button
            title={creating ? "Close new profile" : "Create profile"}
            onPress={() => {
              setCreating(!creating);
              setSelected(null);
            }}
          />
          <Button
            title="Refresh library"
            loading={query.isFetching}
            onPress={() => void query.refetch()}
          />
        </View>
        <DataState query={query} />
        {query.data?.profiles.length === 0 && (
          <Copy dim>
            No profiles yet. Create one from the built-in templates.
          </Copy>
        )}
        {query.data?.profiles.map((profile) => (
          <Pressable
            key={profile.id}
            accessibilityRole="button"
            onPress={() => {
              setSelected(profile);
              setCreating(false);
            }}
            style={[
              styles.chip,
              { marginBottom: spacing.sm },
              selected?.id === profile.id && { borderColor: colors.blue },
            ]}
          >
            <Copy>
              {profile.name} · v{profile.version}
            </Copy>
            <Copy dim>
              {profile.kind} · {time(profile.createdAt)}
            </Copy>
            <Text selectable style={styles.small}>
              {profile.id}
            </Text>
          </Pressable>
        ))}
        <View style={styles.row}>
          <Button
            title="Previous profiles"
            disabled={offset === 0}
            onPress={() => setOffset(Math.max(0, offset - 100))}
          />
          <Copy>{query.data?.total ?? 0} versions</Copy>
          <Button
            title="Next profiles"
            disabled={!query.data || offset + 100 >= query.data.total}
            onPress={() => setOffset(offset + 100)}
          />
        </View>
      </Card>
      {creating && <NewProfile {...ctx} />}
      {selected && (
        <ProfileEditor
          key={selected.id}
          {...ctx}
          profile={selected}
          onSelect={setSelected}
        />
      )}
    </>
  );
}
function NewProfile(ctx: Context) {
  const [name, setName] = useState(""),
    [kind, setKind] = useState<"BEHAVIOR" | "RULES">("BEHAVIOR"),
    [raw, setRaw] = useState("{}");
  const parsed = parsePatch(raw),
    body = {
      worldId: ctx.worldId,
      name: name.trim(),
      kind,
      config: parsed.value,
    };
  const wrongKind =
    parsed.value &&
    Object.keys(parsed.value).some((key) =>
      kind === "BEHAVIOR"
        ? key !== "behavior"
        : !["mode", "mechanics", "developmentSpeed"].includes(key),
    );
  return (
    <Card>
      <Heading>Create reusable profile</Heading>
      <Field
        title="Profile name"
        value={name}
        onChange={setName}
        hint="1–80 characters; each kind has a separate history."
      />
      <Choices
        value={kind}
        options={[
          { value: "BEHAVIOR", title: "Behavior" },
          { value: "RULES", title: "Rules" },
        ]}
        onChange={(value) => {
          setKind(value as typeof kind);
          setRaw("{}");
        }}
      />
      <ConfigEditor
        key={kind}
        raw={raw}
        onChange={setRaw}
        catalog={ctx.catalog}
        kind={kind}
      />
      {wrongKind && (
        <ErrorNote
          error={
            new Error(
              `A ${kind.toLowerCase()} profile contains fields belonging to another concern.`,
            )
          }
        />
      )}
      <ConfirmAction
        key={json(body)}
        title="Create profile"
        description={`Create version 1 of ${name.trim() || "this profile"}, validated against ${ctx.worldName}. Existing empires will be unchanged until the profile is assigned.`}
        path="/admin/bot-profiles"
        body={body}
        disabled={
          !name.trim() ||
          name.trim().length > 80 ||
          !parsed.value ||
          !!wrongKind
        }
      />
    </Card>
  );
}
function ProfileEditor(
  ctx: Context & {
    profile: BotProfile;
    onSelect: (profile: BotProfile) => void;
  },
) {
  const [raw, setRaw] = useState(json(ctx.profile.config)),
    [cloneName, setCloneName] = useState(`${ctx.profile.name} copy`),
    [selected, setSelected] = useState<AdminBot[]>([]),
    [historyOffset, setHistoryOffset] = useState(0),
    [rollbackId, setRollbackId] = useState("");
  const history = useQuery({
    queryKey: ["admin", "profile-history", ctx.profile.id, historyOffset],
    queryFn: () => adminApi.versions(ctx.profile.id, historyOffset),
  });
  const parsed = parsePatch(raw),
    apply = selected.map((bot) => ({
      id: bot.id,
      expectedVersion: bot.configVersion,
    })),
    body = {
      worldId: ctx.worldId,
      config: parsed.value,
      ...(apply.length ? { apply } : {}),
    };
  const latest = historyOffset === 0 ? history.data?.profiles[0] : undefined,
    isOld = latest && latest.id !== ctx.profile.id;
  const rollback = history.data?.profiles.find(
    (profile) => profile.id === rollbackId,
  );
  const rollbackBody = {
    worldId: ctx.worldId,
    targetVersionId: rollbackId,
    ...(apply.length ? { apply } : {}),
  };
  return (
    <Card>
      <Heading>
        {ctx.profile.name} · version {ctx.profile.version}
      </Heading>
      {isOld && (
        <View style={styles.notice}>
          <Copy>
            This is an older version. Open the latest version before publishing
            or restoring history.
          </Copy>
          <Button
            title={`Open version ${latest.version}`}
            onPress={() => ctx.onSelect(latest)}
          />
        </View>
      )}
      <ConfigEditor
        raw={raw}
        onChange={setRaw}
        catalog={ctx.catalog}
        kind={ctx.profile.kind}
      />
      <ApplyTargets
        worldId={ctx.worldId}
        selected={selected}
        onChange={setSelected}
      />
      <ReviewAction
        key={json(body)}
        title="Publish profile version"
        previewPath={`/admin/bot-profiles/${ctx.profile.id}/impact`}
        path={`/admin/bot-profiles/${ctx.profile.id}/versions`}
        body={body}
        disabledReason={
          parsed.error ||
          (isOld ? "Open the latest version to publish." : undefined)
        }
        description={`Create a new immutable version of ${ctx.profile.name}, validated against ${ctx.worldName}. Update ${selected.length} explicitly selected empires. Other assignments keep their existing version.`}
      />
      <Heading>Clone this version</Heading>
      <Field title="Clone name" value={cloneName} onChange={setCloneName} />
      <ConfirmAction
        key={cloneName}
        title="Clone profile"
        description={`Copy version ${ctx.profile.version} into version 1 of ${cloneName.trim()}. No empire assignments change.`}
        path={`/admin/bot-profiles/${ctx.profile.id}/clone`}
        body={{ worldId: ctx.worldId, name: cloneName.trim() }}
        disabled={!cloneName.trim() || cloneName.trim().length > 80}
      />
      <Heading>Version history and rollback</Heading>
      <DataState query={history} />
      {history.data?.profiles.map((profile) => (
        <View key={profile.id} style={{ marginBottom: spacing.md }}>
          <Copy>
            v{profile.version} · {time(profile.createdAt)}
          </Copy>
          <Text selectable style={styles.small}>
            {profile.id}
          </Text>
          <JsonView title="Version configuration" value={profile.config} />
          <View style={styles.row}>
            <Button
              title="Open version"
              onPress={() => ctx.onSelect(profile)}
            />
            <Button
              title="Choose as rollback source"
              disabled={profile.id === ctx.profile.id}
              onPress={() => setRollbackId(profile.id)}
            />
          </View>
        </View>
      ))}
      <View style={styles.row}>
        <Button
          title="Newer versions"
          disabled={historyOffset === 0}
          onPress={() => {
            setHistoryOffset(Math.max(0, historyOffset - 100));
            setRollbackId("");
          }}
        />
        <Button
          title="Older versions"
          disabled={!history.data || historyOffset + 100 >= history.data.total}
          onPress={() => {
            setHistoryOffset(historyOffset + 100);
            setRollbackId("");
          }}
        />
      </View>
      {rollback && (
        <ReviewAction
          key={json(rollbackBody)}
          title="Restore profile version"
          previewPath={`/admin/bot-profiles/${ctx.profile.id}/impact`}
          previewBody={{
            worldId: ctx.worldId,
            config: rollback.config,
            ...(apply.length ? { apply } : {}),
          }}
          path={`/admin/bot-profiles/${ctx.profile.id}/rollback`}
          body={rollbackBody}
          disabledReason={
            isOld
              ? "Open the latest version before restoring history."
              : undefined
          }
          description={`Create a new version using the config from v${rollback.version}. Apply it to ${selected.length} selected empires. History is preserved.`}
        />
      )}
    </Card>
  );
}
function Cohorts(ctx: Context) {
  const [offset, setOffset] = useState(0),
    [selected, setSelected] = useState<BotCohort | null>(null),
    [creating, setCreating] = useState(false);
  const query = useQuery({
    queryKey: ["admin", "cohorts", ctx.worldId, offset],
    queryFn: () => adminApi.cohorts(ctx.worldId, offset),
  });
  const current =
    selected &&
    (query.data?.cohorts.find((cohort) => cohort.id === selected.id) ??
      selected);
  return (
    <>
      <Card>
        <Heading>Cohorts in {ctx.worldName}</Heading>
        <Copy dim>
          A cohort applies a shared config patch after profiles and before
          individual overrides. Saving a cohort validates and refreshes all
          assigned empires.
        </Copy>
        <View style={styles.row}>
          <Button
            title="Create cohort"
            onPress={() => {
              setCreating(true);
              setSelected(null);
            }}
          />
          <Button
            title="Refresh cohorts"
            loading={query.isFetching}
            onPress={() => void query.refetch()}
          />
        </View>
        <DataState query={query} />
        {query.data?.cohorts.length === 0 && (
          <Copy dim>
            No cohorts yet. Create one, then assign empires from Population or
            Spawn.
          </Copy>
        )}
        {query.data?.cohorts.map((cohort) => (
          <Pressable
            key={cohort.id}
            accessibilityRole="button"
            onPress={() => {
              setSelected(cohort);
              setCreating(false);
            }}
            style={[styles.chip, { marginBottom: spacing.sm }]}
          >
            <Copy>{cohort.name}</Copy>
            <Text selectable style={styles.small}>
              {cohort.id}
            </Text>
          </Pressable>
        ))}
        <View style={styles.row}>
          <Button
            title="Previous cohorts"
            disabled={offset === 0}
            onPress={() => setOffset(Math.max(0, offset - 100))}
          />
          <Copy>{query.data?.total ?? 0} cohorts</Copy>
          <Button
            title="Next cohorts"
            disabled={!query.data || offset + 100 >= query.data.total}
            onPress={() => setOffset(offset + 100)}
          />
        </View>
      </Card>
      {creating && <CohortEditor key="new" {...ctx} />}
      {current && (
        <CohortEditor
          key={`${current.id}:${current.revision ?? json(current.config)}`}
          {...ctx}
          cohort={current}
        />
      )}
    </>
  );
}
function CohortEditor(ctx: Context & { cohort?: BotCohort }) {
  const [name, setName] = useState(ctx.cohort?.name ?? ""),
    [raw, setRaw] = useState(json(ctx.cohort?.config ?? {}));
  const parsed = parsePatch(raw);
  const body = {
    worldId: ctx.worldId,
    name: name.trim(),
    config: parsed.value,
    ...(ctx.cohort?.revision ? { expectedRevision: ctx.cohort.revision } : {}),
  };
  return (
    <Card>
      <Heading>{ctx.cohort ? "Edit cohort" : "New cohort"}</Heading>
      <Field title="Cohort name" value={name} onChange={setName} />
      <ConfigEditor raw={raw} onChange={setRaw} catalog={ctx.catalog} />
      <ConfirmAction
        key={json(body)}
        title={ctx.cohort ? "Apply cohort changes" : "Create cohort"}
        description={
          ctx.cohort
            ? `Replace the ${ctx.cohort.name} cohort patch in ${ctx.worldName}. Every assigned empire is affected unless a later individual override wins. The server validates the entire group atomically.`
            : `Create ${name.trim() || "this cohort"} in ${ctx.worldName}. Assign empires from Population or Spawn after saving.`
        }
        path={
          ctx.cohort
            ? `/admin/bot-cohorts/${ctx.cohort.id}`
            : "/admin/bot-cohorts"
        }
        method={ctx.cohort ? "PATCH" : "POST"}
        body={body}
        disabled={!name.trim() || name.trim().length > 80 || !parsed.value}
      />
    </Card>
  );
}
