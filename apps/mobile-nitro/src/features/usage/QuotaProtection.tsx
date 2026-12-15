import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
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
import { T3UIKit } from "app-t3uikit";
import {
  GestureRecognizerState,
  PanGestureRecognizer,
  renderRoot,
  Text,
  TextInput,
  type TextInputRef,
  View,
  ViewController,
} from "nitro-ui-renderer";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { showToast } from "../../ui/uikit.ts";
import { useTheme } from "../../ui/theme.ts";
import { ChoiceRow, ToggleRow } from "../settings/controls.tsx";

const { panel, notices } = createQuotaPanel(
  environmentPresentations.presentationsWithProvidersAtom,
);
const applyChange = createQuotaActions(appAtomRegistry, serverEnvironment);

function Shield({ tone }: { readonly tone: QuotaTone }) {
  const theme = useTheme();
  const colors = {
    off: theme.iconMuted,
    active: theme.variables["--color-update-foreground"],
    near: theme.warningForeground,
    unknown: theme.warningForeground,
    triggered: theme.danger,
  };
  return (
    <Icon
      name={
        tone === "unknown"
          ? "exclamationmark.shield"
          : tone === "off"
            ? "shield"
            : "checkmark.shield"
      }
      color={colors[tone]}
      size={18}
    />
  );
}

export function ComposerQuota(props: Parameters<typeof composerQuota>[0]) {
  const m = useMessages();
  const theme = useTheme();
  const status = composerQuota(props, m);
  if (!status) return null;
  return (
    <Pressable
      onPress={() => appAtomRegistry.set(panel, status.key)}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 4,
        paddingBottom: 4,
      }}
    >
      <Shield tone={status.tone} />
      <Text layout={{ flex: 1 }} fontSize={13} numberOfLines={0} color={theme.secondary}>
        {status.label}
      </Text>
    </Pressable>
  );
}

export function QuotaAccountList({ accounts }: { readonly accounts: readonly QuotaAccount[] }) {
  const m = useMessages();
  const theme = useTheme();
  if (!accounts.length) return null;
  return (
    <View
      layout={{ padding: 16, gap: 4 }}
      style={{ background: theme.groupedCard, cornerRadius: 24 }}
    >
      <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
        {m(QUOTA_COPY.title)}
      </Text>
      {accounts.map((account) => (
        <Pressable
          key={account.key}
          onPress={() => appAtomRegistry.set(panel, account.key)}
          layout={{
            minHeight: 48,
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            paddingTop: 8,
            paddingBottom: 8,
          }}
        >
          <Shield tone={quotaTone(account.state)} />
          <View layout={{ flex: 1, gap: 4 }}>
            <Text fontSize={16} color={theme.foreground} numberOfLines={0}>
              {quotaAccountName(account)}
            </Text>
            {quotaTone(account.state) !== "off" ? (
              <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                {m(QUOTA_COPY.modes[account.state.policy.mode])}
              </Text>
            ) : null}
          </View>
          <Icon name="chevron.right" size={14} color={theme.iconMuted} />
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
  const theme = useTheme();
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
    <View
      layout={{ gap: 8, padding: 16 }}
      style={{ background: theme.groupedCard, cornerRadius: 20 }}
    >
      <Text fontSize={16} fontWeight="medium" numberOfLines={0} color={theme.foreground}>
        {[thread?.title || request.threadId, request.model].join(" · ")}
      </Text>
      <Text fontSize={14} fontWeight="medium" numberOfLines={0} color={theme.warning}>
        {quotaRequestLabel(request, m, account.state)}
      </Text>
      <Text fontSize={14} numberOfLines={0} color={theme.foreground}>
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
            <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
              {m(QUOTA_COPY.caution)}
            </Text>
          ) : null}
          {request.canContinue && mayExempt ? (
            <ToggleRow
              title={m(QUOTA_COPY.exempt)}
              value={exempt}
              onChange={setExempt}
              disabled={disabled}
            />
          ) : null}
          <Button
            fullWidth
            tone="danger"
            label={m(QUOTA_COPY.stop)}
            disabled={disabled}
            onPress={() => apply({ action: "stop", request })}
          />
          {request.canContinue ? (
            <Button
              fullWidth
              tone="primary"
              label={m(QUOTA_COPY.continue)}
              disabled={disabled}
              onPress={() =>
                apply({ action: exempt && mayExempt ? "exempt" : "continue", request })
              }
            />
          ) : null}
        </>
      )}
    </View>
  );
}

function ThresholdInput(props: {
  readonly disabled: boolean;
  readonly value: number;
  readonly onChange: (next: number) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const input = useRef<TextInputRef>(null);
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });
  const gestureRecognizers = useMemo(() => {
    if (props.disabled) return [];
    const pan = new PanGestureRecognizer();
    let start = 0;
    pan.maximumNumberOfTouches = 1;
    pan.gestureRecognizerShouldBegin = (recognizer, view) => {
      const velocity = recognizer.velocity(view);
      return Math.abs(velocity.x) > Math.abs(velocity.y);
    };
    pan.onPan = (recognizer, view) => {
      if (recognizer.state === GestureRecognizerState.Began)
        start = Math.max(1, latest.current.value);
      if (
        recognizer.state !== GestureRecognizerState.Changed &&
        recognizer.state !== GestureRecognizerState.Ended
      )
        return;
      const change =
        (98 * recognizer.translation(view).x) / Math.max(1, view.getFrame().width - 22);
      const next = Math.max(1, Math.min(99, Math.round(start + change)));
      if (next === latest.current.value) return;
      input.current?.setText(String(next));
      latest.current.onChange(next);
    };
    return [pan];
  }, [props.disabled]);
  const fraction = Math.max(0, props.value - 1) / 98;
  return (
    <View layout={{ paddingLeft: 18, paddingRight: 18, gap: 4 }}>
      <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
        {m(QUOTA_COPY.threshold)}
      </Text>
      <View layout={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
        <View
          gestureRecognizers={gestureRecognizers}
          layout={{ flexDirection: "row", flex: 1, height: 44, alignItems: "center" }}
          style={{ opacity: props.disabled ? 0.5 : 1 }}
        >
          <View
            layout={{ height: 6, flex: fraction }}
            style={{ background: theme.primary, cornerRadius: 3 }}
          />
          <View
            layout={{ height: 22, width: 22 }}
            style={{ background: theme.primary, cornerRadius: 11 }}
          />
          <View
            layout={{ height: 6, flex: 1 - fraction }}
            style={{ background: theme.subtleStrong, cornerRadius: 3 }}
          />
        </View>
        <TextInput
          ref={input}
          defaultValue={String(props.value)}
          placeholder="1–99"
          onBeforeTextChange={(edit) =>
            !props.disabled && /^\d{0,2}$/.test(edit.proposedText) ? edit.proposedText : edit.text
          }
          onTextChanged={({ text }) => props.onChange(Number(text))}
          layout={{ height: 44, width: 48 }}
        />
        <Text fontSize={14} color={theme.secondary}>
          %
        </Text>
      </View>
    </View>
  );
}

function AccountPanel({ account }: { readonly account: QuotaAccount }) {
  const m = useMessages();
  const theme = useTheme();
  const minute = useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot);
  const now = Date.parse(`${minute}:00Z`);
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
    <View layout={{ gap: 12 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Shield tone={quotaTone(state)} />
        <Text
          layout={{ flex: 1 }}
          fontSize={16}
          fontWeight="medium"
          numberOfLines={0}
          color={theme.foreground}
        >
          {quotaAccountName(account)}
        </Text>
        {canRefresh ? (
          <Button
            compact
            label={m(QUOTA_COPY.refresh)}
            disabled={busy || !account.connected}
            onPress={() => void apply({ action: "refresh" })}
          />
        ) : null}
      </View>
      {failed ? (
        <Text fontSize={14} color={theme.danger} numberOfLines={0}>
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
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {m(QUOTA_COPY.readOnly)}
        </Text>
      )}
      <View style={{ background: theme.groupedCard, cornerRadius: 20 }}>
        <ToggleRow
          title={m(QUOTA_COPY.title)}
          value={policy.enabled}
          description={m(
            !state.windows.length
              ? QUOTA_COPY.unknown
              : policy.enabled && !policy.windows.some((rule) => rule.enabled)
                ? QUOTA_COPY.unprotected
                : QUOTA_COPY.trigger,
          )}
          disabled={disabled}
          onChange={(enabled) => setPolicy({ ...policy, enabled })}
        />
        {state.windows.map((window) => {
          const rule = policy.windows.find((row) => row.id === window.id);
          if (!rule) return null;
          const active = policy.enabled && rule.enabled;
          const remaining = window.remaining;
          return (
            <View key={window.id} layout={{ paddingBottom: 12, gap: 8 }}>
              <ToggleRow
                title={quotaWindowLabel(window, m)}
                description={quotaWindowSummary(window, now, m)}
                value={rule.enabled}
                disabled={disabled || !policy.enabled}
                onChange={(enabled) => setPolicy(quotaRuleChange(policy, window.id, { enabled }))}
              />
              <View
                layout={{ height: 8, marginLeft: 18, marginRight: 18, flexDirection: "row" }}
                style={{ background: theme.subtleStrong, cornerRadius: 4 }}
              >
                {remaining === undefined ? null : (
                  <>
                    <View
                      layout={{ flex: remaining / 100 }}
                      style={{
                        background:
                          quotaTone(state, window.id) === "triggered"
                            ? theme.danger
                            : quotaTone(state, window.id) === "near"
                              ? theme.warningForeground
                              : theme.variables["--color-update-foreground"],
                        cornerRadius: 4,
                      }}
                    />
                    <View layout={{ flex: 1 - remaining / 100 }} />
                  </>
                )}
                {active && rule.threshold > 0 ? (
                  <View
                    layout={{
                      position: "absolute",
                      top: -3,
                      bottom: -3,
                      left: 0,
                      right: 0,
                      flexDirection: "row",
                    }}
                  >
                    <View layout={{ flex: rule.threshold / 100 }} />
                    <View
                      layout={{ width: 2 }}
                      style={{ background: theme.foreground, cornerRadius: 1 }}
                    />
                    <View layout={{ flex: 1 - rule.threshold / 100 }} />
                  </View>
                ) : null}
              </View>
              {active ? (
                <ThresholdInput
                  disabled={disabled}
                  value={rule.threshold}
                  onChange={(threshold) =>
                    setPolicy(quotaRuleChange(policy, window.id, { threshold }))
                  }
                />
              ) : null}
            </View>
          );
        })}
        {policy.enabled
          ? (["warn", "ask", "strict"] as const).map((mode) => (
              <ChoiceRow
                key={mode}
                title={m(QUOTA_COPY.modes[mode])}
                selected={mode === policy.mode}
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

let sheet: ViewController | undefined;
let native: T3UIKit | undefined;
let presented = false;

function SheetContents() {
  const accounts = useAtomValue(panel);
  const theme = useTheme();
  const m = useMessages();
  return (
    <ScrollPage
      gap={20}
      paddingHorizontal={16}
      paddingTop={16}
      paddingBottom={24}
      background={theme.screen}
    >
      {accounts.map((account) => (
        <AccountPanel key={quotaEditorKey(account)} account={account} />
      ))}
      <Button fullWidth label={m(QUOTA_COPY.done)} onPress={() => native?.dismissSheet()} />
    </ScrollPage>
  );
}

export function QuotaProtectionHost() {
  const open = useAtomValue(panel, (accounts) => accounts.length > 0);
  const m = useMessages();
  const notice = quotaNotice(useAtomValue(notices), m);
  const actionTitle = m(QUOTA_COPY.title);
  const key = notice?.key;
  const message = notice ? [notice.message, notice.label].join(" · ") : null;
  useEffect(() => {
    if (!message || !key) return;
    return showToast({
      message,
      actionTitle,
      onAction: () => appAtomRegistry.set(panel, key),
      onDismiss: () => appAtomRegistry.set(panel, null),
    });
  }, [message, key, actionTitle]);
  useEffect(() => {
    if (!open || presented) return;
    presented = true;
    if (!sheet) {
      sheet = new ViewController();
      renderRoot(
        <RegistryContext.Provider value={appAtomRegistry}>
          <SheetContents />
        </RegistryContext.Provider>,
        sheet,
      );
    }
    native ??= new T3UIKit();
    native.presentSheet(
      sheet,
      mNow(QUOTA_COPY.title),
      "",
      () => {},
      () => {
        presented = false;
        appAtomRegistry.set(panel, null);
      },
    );
  }, [open]);
  return null;
}
