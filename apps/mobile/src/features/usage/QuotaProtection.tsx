import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  composerQuota,
  createQuotaActions,
  createQuotaPanel,
  QUOTA_COPY,
  quotaAccountName,
  quotaEditorKey,
  quotaRequestLabel,
  quotaRequestReasons,
  quotaRuleChange,
  quotaTone,
  quotaWindowLabel,
  quotaWindowSummary,
  quotaPolicyToSave,
  quotaNotice,
  type QuotaAccount,
  type QuotaAction,
  type QuotaTone,
} from "@t3tools/client-runtime/state/quotaProtection";
import { useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Toast } from "../../components/ui/Toast";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { SliderRow } from "../../components/ui/SliderRow";
import { useNowMinuteMs } from "../../lib/clock";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";

const { panel, notices } = createQuotaPanel(
  environmentPresentations.presentationsWithProvidersAtom,
);
const applyChange = createQuotaActions(appAtomRegistry, serverEnvironment);
const tint = {
  off: "accent-icon-muted",
  active: "accent-update-foreground",
  near: "accent-warning-foreground",
  unknown: "accent-warning-foreground",
  triggered: "accent-danger-foreground",
} as const;

function Shield({ tone }: { readonly tone: QuotaTone }) {
  return (
    <SymbolView
      name={tone === "unknown" ? "exclamationmark.shield" : "shield"}
      size={18}
      tintColorClassName={tint[tone]}
    />
  );
}

export function ComposerQuota(props: Parameters<typeof composerQuota>[0]) {
  const m = useMessages();
  const status = composerQuota(props, m);
  if (!status) return null;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => appAtomRegistry.set(panel, status.key)}
      className="flex-row items-center gap-2 px-4 py-1"
    >
      <Shield tone={status.tone} />
      <Text className="flex-1 text-sm text-foreground-muted">{status.label}</Text>
    </Pressable>
  );
}

export function QuotaAccountList({ accounts }: { readonly accounts: readonly QuotaAccount[] }) {
  const m = useMessages();
  if (!accounts.length) return null;
  return (
    <View className="rounded-[24px] border-continuous bg-grouped-card p-4">
      <Text className="pb-1 text-sm font-t3-medium text-foreground">{m(QUOTA_COPY.title)}</Text>
      {accounts.map((account) => (
        <Pressable
          key={account.key}
          accessibilityRole="button"
          className="min-h-12 flex-row items-center gap-3 py-2"
          onPress={() => appAtomRegistry.set(panel, account.key)}
        >
          <Shield tone={quotaTone(account.state)} />
          <View className="flex-1 gap-1">
            <Text className="text-base text-foreground">{quotaAccountName(account)}</Text>
            {quotaTone(account.state) !== "off" ? (
              <Text className="text-sm text-foreground-muted">
                {m(QUOTA_COPY.modes[account.state.policy.mode])}
              </Text>
            ) : null}
          </View>
          <SymbolView name="chevron.right" size={14} tintColorClassName="accent-icon-muted" />
        </Pressable>
      ))}
    </View>
  );
}

function RequestCard({
  account,
  request,
  busy,
  now,
  apply,
}: {
  readonly account: QuotaAccount;
  readonly request: QuotaAccount["requests"][number];
  readonly busy: boolean;
  readonly now: number;
  readonly apply: (action: QuotaAction) => void;
}) {
  const m = useMessages();
  const [exempt, setExempt] = useState(false);
  const thread = useAtomValue(
    environmentThreadShells.threadShellAtom(
      scopeThreadRef(account.environmentId, request.threadId),
    ),
  );
  const allowed = useAtomValue(
    serverEnvironment.resolveQuotaProtection.permissionAtom(account.environmentId),
  );
  const mayExempt =
    useAtomValue(
      serverEnvironment.resolveQuotaProtection.permissionAtom(account.environmentId, {
        action: "exempt",
      }),
    ) && request.canExempt;
  const disabled = busy || !account.connected || !allowed;
  return (
    <View className="gap-2 rounded-[20px] bg-grouped-card p-4">
      <Text className="text-base font-t3-medium text-foreground">
        {[thread?.title || request.threadId, request.model].join(" · ")}
      </Text>
      <Text className="text-sm font-t3-medium text-warning-foreground">
        {quotaRequestLabel(request, m, account.state)}
      </Text>
      <Text className="text-sm text-foreground">
        {quotaRequestReasons(account, request, m, now)}
      </Text>
      {request.phase === "notice" ? (
        <>
          {thread?.runtime?.activeRunId === request.runId ? (
            <Button
              tone="danger"
              label={m(QUOTA_COPY.stop)}
              disabled={disabled}
              onPress={() => apply({ action: "stop", request })}
            />
          ) : null}
          <Button
            label={m(QUOTA_COPY.dismiss)}
            disabled={disabled}
            onPress={() => apply({ action: "dismiss", request })}
          />
        </>
      ) : (
        <>
          {request.canContinue ? (
            <Text className="text-sm text-foreground-muted">{m(QUOTA_COPY.caution)}</Text>
          ) : null}
          {request.canContinue && mayExempt ? (
            <ListToggleRow
              label={m(QUOTA_COPY.exempt)}
              value={exempt}
              onValueChange={setExempt}
              disabled={disabled}
            />
          ) : null}
          <View className="flex-row flex-wrap gap-2">
            <Button
              tone="danger"
              label={m(QUOTA_COPY.stop)}
              disabled={disabled}
              onPress={() => apply({ action: "stop", request })}
            />
            {request.canContinue ? (
              <Button
                tone="primary"
                label={m(QUOTA_COPY.continue)}
                disabled={disabled}
                onPress={() =>
                  apply({ action: exempt && mayExempt ? "exempt" : "continue", request })
                }
              />
            ) : null}
          </View>
        </>
      )}
    </View>
  );
}

function AccountPanel({ account }: { readonly account: QuotaAccount }) {
  const m = useMessages();
  const now = useNowMinuteMs();
  const { environmentId, state } = account;
  const canEdit = useAtomValue(serverEnvironment.setQuotaProtection.permissionAtom(environmentId));
  const canRefresh = useAtomValue(serverEnvironment.refreshProviders.permissionAtom(environmentId));
  const [policy, setPolicy] = useState(state.policy);
  const nextPolicy = quotaPolicyToSave(policy, state.policy);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef(false);
  const disabled = busy || !canEdit || !account.connected || !state.windows.length;
  const apply = async (change: QuotaAction) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailed(false);
    const applied = await applyChange(account, change).catch(() => false);
    pending.current = false;
    setBusy(false);
    setFailed(!applied);
  };
  return (
    <View className="gap-3">
      <View className="flex-row items-center gap-2">
        <Shield tone={quotaTone(state)} />
        <Text className="flex-1 text-base font-t3-medium text-foreground">
          {quotaAccountName(account)}
        </Text>
        {canRefresh ? (
          <Button
            size="compact"
            label={m(QUOTA_COPY.refresh)}
            disabled={busy || !account.connected}
            onPress={() => void apply({ action: "refresh" })}
          />
        ) : null}
      </View>
      {failed ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {m(QUOTA_COPY.failed)}
        </Text>
      ) : null}
      {account.requests.map((request) => (
        <RequestCard
          key={JSON.stringify([request.id, request.phase, request.reasons])}
          account={account}
          request={request}
          busy={busy}
          now={now}
          apply={(change) => void apply(change)}
        />
      ))}
      {canEdit ? null : (
        <Text className="text-sm text-foreground-muted">{m(QUOTA_COPY.readOnly)}</Text>
      )}
      <View className="overflow-hidden rounded-[20px] bg-grouped-card">
        <ListToggleRow
          label={m(QUOTA_COPY.title)}
          value={policy.enabled}
          description={m(
            !state.windows.length
              ? QUOTA_COPY.unknown
              : policy.enabled && !policy.windows.some((rule) => rule.enabled)
                ? QUOTA_COPY.unprotected
                : QUOTA_COPY.trigger,
          )}
          disabled={disabled}
          onValueChange={(enabled) => setPolicy({ ...policy, enabled })}
        />
        {state.windows.map((window) => {
          const rule = policy.windows.find((row) => row.id === window.id);
          if (!rule) return null;
          const active = policy.enabled && rule.enabled;
          const onChange = (threshold: number) =>
            setPolicy(quotaRuleChange(policy, window.id, { threshold }));
          return (
            <View key={window.id} className="border-t border-border-subtle pb-3">
              <ListToggleRow
                label={quotaWindowLabel(window, m)}
                description={quotaWindowSummary(window, now, m)}
                value={rule.enabled}
                disabled={disabled || !policy.enabled}
                onValueChange={(enabled) =>
                  setPolicy(quotaRuleChange(policy, window.id, { enabled }))
                }
              />
              <View className="mx-4 h-2 rounded-full bg-subtle-strong">
                {window.remaining === undefined ? null : (
                  <View
                    className={
                      quotaTone(state, window.id) === "triggered"
                        ? "h-2 rounded-full bg-danger-foreground"
                        : quotaTone(state, window.id) === "near"
                          ? "h-2 rounded-full bg-warning-foreground"
                          : "h-2 rounded-full bg-update-foreground"
                    }
                    style={{ width: `${window.remaining}%` }}
                  />
                )}
                {active && rule.threshold > 0 ? (
                  <View
                    className="absolute -top-1 h-4 w-0.5 rounded bg-foreground"
                    style={{ left: `${rule.threshold}%` }}
                  />
                ) : null}
              </View>
              {active ? (
                <View className="flex-row items-center gap-1 pr-4">
                  <View className="flex-1">
                    <SliderRow
                      label={m(QUOTA_COPY.threshold)}
                      icon="shield"
                      min={1}
                      max={99}
                      step={1}
                      value={Math.max(1, rule.threshold)}
                      valueLabel={rule.threshold ? `${rule.threshold}%` : "1–99%"}
                      disabled={disabled}
                      onChange={onChange}
                    />
                  </View>
                  <AppTextInput
                    accessibilityLabel={m(QUOTA_COPY.threshold)}
                    className="min-h-11 w-16 rounded-xl bg-subtle px-1 py-2 text-center text-base tabular-nums text-foreground"
                    keyboardType="number-pad"
                    editable={!disabled}
                    maxLength={2}
                    selectTextOnFocus
                    value={rule.threshold ? String(rule.threshold) : ""}
                    placeholder="1–99"
                    onChangeText={(value) => {
                      if (/^\d{0,2}$/.test(value)) onChange(Number(value));
                    }}
                  />
                  <Text className="text-sm text-foreground-muted">%</Text>
                </View>
              ) : null}
            </View>
          );
        })}
        {policy.enabled
          ? (["warn", "ask", "strict"] as const).map((mode) => (
              <ListChoiceRow
                key={mode}
                label={m(QUOTA_COPY.modes[mode])}
                selected={mode === policy.mode}
                separated
                disabled={disabled}
                onPress={() => setPolicy({ ...policy, mode })}
              />
            ))
          : null}
      </View>
      {canEdit ? (
        <Button
          fullWidth
          tone="primary"
          label={m(QUOTA_COPY.save)}
          disabled={disabled || !nextPolicy}
          onPress={() => {
            if (nextPolicy) void apply({ action: "save", policy: nextPolicy });
          }}
        />
      ) : null}
    </View>
  );
}

function QuotaNotice() {
  const m = useMessages();
  const { top } = useSafeAreaInsets();
  const notice = quotaNotice(useAtomValue(notices), m);
  if (!notice) return null;
  return (
    <View className="absolute inset-x-3 z-[100]" style={{ top: top + 8 }} pointerEvents="box-none">
      <Toast
        tone="warning"
        message={notice.message}
        description={notice.label}
        dismissMode="swipe"
        onDismiss={() => appAtomRegistry.set(panel, null)}
        action={{
          label: m(QUOTA_COPY.title),
          onPress: () => appAtomRegistry.set(panel, notice.key),
        }}
      />
    </View>
  );
}

export function QuotaProtectionHost() {
  const m = useMessages();
  const accounts = useAtomValue(panel);
  if (!accounts.length) return <QuotaNotice />;
  return (
    <Sheet title={m(QUOTA_COPY.title)} onClose={() => appAtomRegistry.set(panel, null)}>
      <SheetScrollView contentContainerClassName="gap-5 p-4" keyboardShouldPersistTaps="handled">
        {accounts.map((account) => (
          <AccountPanel key={quotaEditorKey(account)} account={account} />
        ))}
      </SheetScrollView>
    </Sheet>
  );
}
