import { useAtomValue } from "@effect/atom-react";
import {
  QUOTA_COPY,
  displayQuotaProtection,
  quotaAccounts,
  quotaAccountName,
  quotaPolicyToSave,
  quotaRuleChange,
  quotaTone,
  quotaRequestReasons,
  quotaRequestLabel,
  quotaWindowLabel,
  quotaWindowSummary,
  type QuotaAccount,
} from "@t3tools/client-runtime/state/quotaProtection";
import type {
  EnvironmentId,
  ProviderInstanceId,
  QuotaProtectionPolicy,
  QuotaProtectionWindow,
  ResolveQuotaProtectionInput,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { create } from "zustand";

import { useNowMinute } from "../../hooks/useNowMinute";
import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { cn } from "../../lib/utils";
import { useQuietThreadShell } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkingThreadPopout } from "../../threadPopoutStore";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { RefreshIcon } from "../ui/refresh-icon";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { ProtectionIcon, ProtectionTick, protectionMark } from "./QuotaProtectionIndicator";

type Request = QuotaAccount["requests"][number];
type Target = Pick<QuotaAccount, "environmentId"> & {
  readonly instanceId: ProviderInstanceId;
  readonly accountKey: string;
  readonly view: "settings" | "requests";
};
const useTarget = create<{ target: Target | null }>(() => ({ target: null }));

export function openQuotaProtection(
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
  accountKey: string,
  view: Target["view"] = "settings",
) {
  useTarget.setState({ target: { environmentId, instanceId, accountKey, view } });
}

function ThresholdEditor({
  window,
  rule,
  disabled,
  now,
  onChange,
}: {
  window: QuotaProtectionWindow;
  rule: QuotaProtectionPolicy["windows"][number];
  disabled: boolean;
  now: number;
  onChange: (value: QuotaProtectionPolicy["windows"][number]) => void;
}) {
  const m = useMessages();
  const label = quotaWindowLabel(window, m);
  const thresholdLabel = [label, m(QUOTA_COPY.threshold)].join(" · ");
  const fraction = (rule.threshold - 1) / 98;
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <div className="space-y-2 py-3">
      <label className="flex items-center justify-between gap-3">
        <span className="min-w-0">
          <span className="block text-sm font-medium wrap-anywhere">{label}</span>
          <span className="text-xs text-muted-foreground tabular-nums">
            {quotaWindowSummary(window, now, m)}
          </span>
        </span>
        <Switch
          size="sm"
          aria-label={label}
          disabled={disabled}
          checked={rule.enabled}
          onCheckedChange={(enabled) => onChange({ ...rule, enabled })}
        />
      </label>
      <div className={cn("flex items-center gap-2", (disabled || !rule.enabled) && "opacity-60")}>
        <input
          type="range"
          min={1}
          max={99}
          step={1}
          value={rule.threshold}
          aria-label={thresholdLabel}
          aria-valuetext={rule.threshold + "%"}
          className="settings-slider min-w-0 flex-1"
          style={
            {
              "--settings-slider-progress": fraction * 100 + "%",
              "--settings-slider-fill-offset": 0.5 - fraction + "rem",
            } as CSSProperties
          }
          disabled={disabled || !rule.enabled}
          onChange={(event) => {
            setTyped(null);
            onChange({ ...rule, threshold: event.currentTarget.valueAsNumber });
          }}
        />
        <span className="w-14 shrink-0">
          <Input
            type="number"
            inputMode="numeric"
            size="compact"
            min={1}
            max={99}
            step={1}
            value={typed ?? rule.threshold}
            aria-label={thresholdLabel}
            disabled={disabled || !rule.enabled}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setTyped(value);
              if (value)
                onChange({
                  ...rule,
                  threshold: Math.min(99, Math.max(1, Math.round(Number(value)))),
                });
            }}
            onBlur={() => setTyped(null)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing)
                event.currentTarget.blur();
            }}
          />
        </span>
        <span className="text-xs text-muted-foreground">%</span>
      </div>
    </div>
  );
}

function ProtectionSettings({
  account,
  instanceId,
  close,
  review,
}: {
  account: QuotaAccount;
  instanceId: ProviderInstanceId;
  close: () => void;
  review: () => void;
}) {
  const { environmentId, state } = account;
  const displayState = displayQuotaProtection(account.provider) ?? state;
  const gt = useGT();
  const m = useMessages();
  const now = Date.parse(useNowMinute() + ":00Z");
  const [draft, setDraft] = useState(state.policy);
  const [revision, setRevision] = useState(state.revision);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const canManage = useAtomValue(
    serverEnvironment.setQuotaProtection.permissionAtom(environmentId),
  );
  const save = useAtomCommand(serverEnvironment.setQuotaProtection, { reportFailure: false });
  const stale = revision !== state.revision;
  const disabled = busy || !canManage || !account.connected || stale;
  const policy = quotaPolicyToSave(draft, state.policy);
  const protectedWindow = draft.windows.some(
    (rule) => rule.enabled && state.windows.some((window) => window.id === rule.id),
  );
  const submit = async () => {
    if (disabled || !policy) return;
    setBusy(true);
    setFailed(false);
    const result = await save({
      environmentId,
      input: { accountKey: state.accountKey, instanceId, revision, policy },
    });
    setBusy(false);
    if (result._tag === "Success" && result.value) close();
    else setFailed(true);
  };
  return (
    <>
      <DialogPanel>
        {account.requests.length > 0 && (
          <Button size="sm" variant="warning-outline" onClick={review}>
            {gt`Review tasks`} · {account.requests.length}
          </Button>
        )}
        <div>
          <label className="flex items-center justify-between gap-3 pb-3 text-sm font-semibold">
            {gt`Enable quota protection`}
            <Switch
              checked={draft.enabled}
              disabled={disabled}
              onCheckedChange={(enabled) => setDraft({ ...draft, enabled })}
            />
          </label>
          <p className="pb-2 text-xs text-muted-foreground">{m(QUOTA_COPY.trigger)}</p>
          <div className="divide-y border-y">
            {displayState.windows.map((window) => {
              const rule = draft.windows.find((item) => item.id === window.id);
              if (!rule) return null;
              return (
                <ThresholdEditor
                  key={window.id}
                  window={window}
                  rule={rule}
                  disabled={disabled || !draft.enabled}
                  now={now}
                  onChange={(next) =>
                    setDraft((current) => quotaRuleChange(current, window.id, next))
                  }
                />
              );
            })}
          </div>
        </div>
        <fieldset className="space-y-2.5 text-sm">
          <legend className="font-medium">{gt`At the threshold`}</legend>
          <RadioGroup
            value={draft.mode}
            disabled={disabled || !draft.enabled}
            onValueChange={(mode) => {
              if (mode === "ask" || mode === "strict" || mode === "warn")
                setDraft({ ...draft, mode });
            }}
          >
            {(["warn", "ask", "strict"] as const).map((mode) => (
              <label key={mode} className="flex items-center gap-2">
                <Radio value={mode} />
                {m(QUOTA_COPY.modes[mode])}
              </label>
            ))}
          </RadioGroup>
        </fieldset>
        {!canManage && <p className="text-xs text-muted-foreground">{m(QUOTA_COPY.readOnly)}</p>}
        {draft.enabled && !protectedWindow && (
          <p role="alert" className="text-xs text-warning-foreground">
            {m(QUOTA_COPY.unprotected)}
          </p>
        )}
        {(failed || stale) && (
          <p role="alert" className="text-xs text-error-foreground">
            {m(QUOTA_COPY.failed)}
          </p>
        )}
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" onClick={close}>{gt`Cancel`}</Button>
        {stale && (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => {
              setDraft(state.policy);
              setRevision(state.revision);
              setFailed(false);
            }}
          >
            {m(QUOTA_COPY.refresh)}
          </Button>
        )}
        <Button disabled={disabled || !policy} onClick={() => void submit()}>
          {busy ? gt`Saving…` : m(QUOTA_COPY.save)}
        </Button>
      </DialogFooter>
    </>
  );
}

function TaskAction({
  account,
  request,
  showReasons,
}: {
  account: QuotaAccount;
  request: Request;
  showReasons: boolean;
}) {
  const m = useMessages();
  const { environmentId } = account;
  const state =
    account.instances.find((provider) => provider.instanceId === request.instanceId)
      ?.quotaProtection ?? account.state;
  const thread = useQuietThreadShell({ environmentId, threadId: request.threadId });
  const [exempt, setExempt] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const resolve = useAtomCommand(serverEnvironment.resolveQuotaProtection, {
    reportFailure: false,
  });
  const canRespond = useAtomValue(
    serverEnvironment.resolveQuotaProtection.permissionAtom(environmentId),
  );
  const mayExempt = useAtomValue(
    serverEnvironment.resolveQuotaProtection.permissionAtom(environmentId, { action: "exempt" }),
  );
  const canExempt = mayExempt && request.canExempt && request.canContinue;
  const disabled = busy || !canRespond || !account.connected;
  const act = async (action: ResolveQuotaProtectionInput["action"]) => {
    if (disabled) return;
    setBusy(true);
    setFailed(false);
    const result = await resolve({
      environmentId,
      input: {
        instanceId: request.instanceId,
        accountKey: state.accountKey,
        revision: state.revision,
        requestId: request.id,
        action,
      },
    });
    if (result._tag === "Failure" || !result.value) {
      setFailed(true);
      setBusy(false);
    }
  };
  const notice = request.phase === "notice";

  return (
    <div className="space-y-2.5 py-3 text-sm first:pt-0 last:pb-0">
      <div className="space-y-1">
        <p className="text-sm font-medium wrap-anywhere">
          {thread?.title || request.threadId}{" "}
          <span className="text-xs font-normal text-muted-foreground">· {request.model}</span>
        </p>
        {showReasons && (
          <p className="text-xs whitespace-pre-line text-error-foreground">
            {quotaRequestReasons(account, request, m)}
          </p>
        )}
        {!notice && (
          <p
            className={cn(
              "text-xs",
              request.phase === "running" ? "text-warning-foreground" : "text-muted-foreground",
            )}
          >
            {quotaRequestLabel(request, m)}
          </p>
        )}
      </div>
      {canExempt && (
        <label className="flex items-center gap-2 text-xs">
          <Checkbox checked={exempt} disabled={disabled} onCheckedChange={setExempt} />
          {m(QUOTA_COPY.exempt)}
        </label>
      )}
      {failed && (
        <p role="alert" className="text-xs text-error-foreground">
          {m(QUOTA_COPY.failed)}
        </p>
      )}
      {!canRespond && <p className="text-xs text-muted-foreground">{m(QUOTA_COPY.readOnly)}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        {(!notice || thread?.runtime?.activeRunId === request.runId) && (
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={disabled}
            onClick={() => void act("stop")}
          >
            {m(QUOTA_COPY.stop)}
          </Button>
        )}
        {request.canContinue && (
          <Button
            size="sm"
            disabled={disabled}
            onClick={() => void act(canExempt && exempt ? "exempt" : "continue")}
          >
            {m(QUOTA_COPY.continue)}
          </Button>
        )}
        {notice && (
          <Button
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => void act("dismiss")}
          >
            {m(QUOTA_COPY.dismiss)}
          </Button>
        )}
      </div>
    </div>
  );
}

function ProtectionReview({ account, settings }: { account: QuotaAccount; settings: () => void }) {
  const { environmentId, requests } = account;
  const first = requests[0];
  const showReasons =
    !first?.reasons.length ||
    requests.some(
      (request) =>
        request.instanceId !== first.instanceId ||
        request.reasons.length !== first.reasons.length ||
        request.reasons.some((id) => !first.reasons.includes(id)),
    );
  const state =
    account.instances.find((provider) => provider.instanceId === first?.instanceId)
      ?.quotaProtection ?? account.state;
  const gt = useGT();
  const m = useMessages();
  const now = Date.parse(useNowMinute() + ":00Z");
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useAtomCommand(serverEnvironment.refreshProviders);
  const canRefresh = useAtomValue(serverEnvironment.refreshProviders.permissionAtom(environmentId));
  const refreshLimits = async () => {
    setRefreshing(true);
    const ids = new Set(requests.map((item) => item.instanceId));
    await Promise.all(
      [...ids].map((instanceId) =>
        refresh({ environmentId, input: { instanceId, limitsOnly: true, fresh: true } }),
      ),
    );
    setRefreshing(false);
  };
  return (
    <>
      <DialogPanel>
        {state.windows.length > 0 && requests.some((request) => request.reasons.length > 0) && (
          <div className="space-y-3 rounded-xl border bg-muted/25 p-3">
            {state.windows.map((window) => {
              const triggered = requests.some((request) => request.reasons.includes(window.id));
              const mark = protectionMark(state, window.id, m);
              return (
                <div key={window.id} className="space-y-1.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <span className="font-medium">{quotaWindowLabel(window, m)}</span>
                    <span
                      className={cn(
                        "tabular-nums",
                        triggered ? "text-error-foreground" : "text-muted-foreground",
                      )}
                    >
                      {quotaWindowSummary(window, now, m)}
                    </span>
                  </div>
                  <div className="relative h-1.5 rounded-full bg-muted-foreground/15">
                    {window.remaining !== undefined && (
                      <div
                        className={cn("h-full rounded-full", triggered ? "bg-error" : "bg-info")}
                        style={{ width: window.remaining + "%" }}
                      />
                    )}
                    {mark && <ProtectionTick threshold={mark.threshold} />}
                  </div>
                  {triggered && mark && <div className="text-error-foreground">{mark.text}</div>}
                </div>
              );
            })}
          </div>
        )}
        {requests.some((request) => request.canContinue) && (
          <p className="text-xs text-muted-foreground">{m(QUOTA_COPY.caution)}</p>
        )}
        <div className="divide-y">
          {requests.map((request) => (
            <TaskAction
              key={requestKey(account, request)}
              account={account}
              request={request}
              showReasons={showReasons}
            />
          ))}
        </div>
      </DialogPanel>
      <DialogFooter>
        {state.windows.length > 0 && (
          <Button size="sm" variant="outline" onClick={settings}>{gt`Settings`}</Button>
        )}
        <Button
          size="sm"
          variant="outline"
          disabled={refreshing || !canRefresh || !account.connected}
          onClick={() => void refreshLimits()}
        >
          <RefreshIcon refreshing={refreshing} />
          {m(QUOTA_COPY.refresh)}
        </Button>
      </DialogFooter>
    </>
  );
}

function noticeTitle(account: QuotaAccount, m: ReturnType<typeof useMessages>) {
  const titles = account.requests.map((request) => {
    const state = account.instances.find(
      (provider) => provider.instanceId === request.instanceId,
    )?.quotaProtection;
    return quotaRequestLabel(request, m, state ?? account.state);
  });
  return [...new Set(titles)].join(" · ");
}

function QuotaNotice({ account, focused }: { account: QuotaAccount; focused: boolean }) {
  const m = useMessages();
  const title = m(QUOTA_COPY.title);
  const provider = account.provider;
  const accountKey = account.state.accountKey;
  const environmentId = account.environmentId;
  const description = [
    quotaAccountName(account),
    ...new Set(account.requests.map((request) => quotaRequestReasons(account, request, m))),
  ].join(" · ");
  const action = noticeTitle(account, m);
  const seen = useRef<string | null>(null);
  const toast = useRef<string | null>(null);
  const key = JSON.stringify(
    account.requests.map((request) => requestKey(account, request)).sort(),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep one toast per batch of notices, even as the percentages and focused window change.
  useEffect(() => {
    if (!focused || seen.current === key) return;
    seen.current = key;
    if (toast.current) toastManager.close(toast.current);
    const id = toastManager.add({
      type: "warning",
      title: action,
      description,
      actionProps: {
        children: title,
        onClick: () => {
          toastManager.close(id);
          openQuotaProtection(environmentId, provider.instanceId, accountKey, "requests");
        },
      },
    });
    toast.current = id;
  }, [accountKey, action, description, environmentId, provider.instanceId, title, key, focused]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Close a toast when another device handles the request or the account is disconnected.
  useEffect(
    () => () => {
      if (toast.current) toastManager.close(toast.current);
      seen.current = null;
    },
    [],
  );
  return null;
}

function AccountDialog({
  account,
  target,
  close,
}: {
  account: QuotaAccount;
  target: Target;
  close: () => void;
}) {
  const m = useMessages();
  const instance =
    account.instances.find((item) => item.instanceId === target.instanceId) ?? account.provider;
  const setView = (view: Target["view"]) =>
    openQuotaProtection(account.environmentId, instance.instanceId, account.state.accountKey, view);
  const popup = useRef<HTMLDivElement>(null);
  const review = target.view === "requests" && account.requests.length > 0;
  const title =
    review && account.requests.every((request) => request.phase === "notice")
      ? noticeTitle(account, m)
      : m(QUOTA_COPY.title);
  const selectedAccount = {
    ...account,
    provider: instance,
    state: instance.quotaProtection ?? account.state,
  };
  const subtitle = quotaAccountName(selectedAccount);
  return (
    <DialogWindow onWindowClosed={close}>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogPopup className="max-w-md" ref={popup} initialFocus={popup}>
          <DialogHeader>
            <DialogTitle>
              <span className="flex items-center gap-2 pe-5">
                <ProtectionIcon
                  tone={
                    review
                      ? !selectedAccount.state.windows.length
                        ? "unknown"
                        : quotaTone(selectedAccount.state)
                      : quotaTone(
                          displayQuotaProtection(selectedAccount.provider) ?? selectedAccount.state,
                        )
                  }
                  className="size-5"
                />
                {title}
              </span>
            </DialogTitle>
            <DialogDescription>
              <span className="wrap-anywhere">{subtitle}</span>
            </DialogDescription>
          </DialogHeader>
          {review ? (
            <ProtectionReview account={account} settings={() => setView("settings")} />
          ) : (
            <ProtectionSettings
              key={JSON.stringify([
                instance.instanceId,
                selectedAccount.state.windows.map((window) => window.id).sort(),
              ])}
              account={selectedAccount}
              instanceId={instance.instanceId}
              close={close}
              review={() => setView("requests")}
            />
          )}
        </DialogPopup>
      </Dialog>
    </DialogWindow>
  );
}

function requestKey(account: QuotaAccount, request: Request) {
  return JSON.stringify([
    account.key,
    request.id,
    request.instanceId,
    request.phase,
    request.reasons,
    account.state.revision,
  ]);
}

export function QuotaProtectionDialogHost() {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const accounts = quotaAccounts(presentations).filter((account) => account.connected);
  const target = useTarget((state) => state.target);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const working = useWorkingThreadPopout();
  const focused = useSyncExternalStore(
    (notify) => subscribeDocumentActivity(notify, working?.window),
    () => getDocumentActivity(working?.window).focused,
  );
  const selected =
    target &&
    accounts.find(
      (account) =>
        account.environmentId === target.environmentId &&
        account.state.accountKey === target.accountKey &&
        account.instances.some((provider) => provider.instanceId === target.instanceId) &&
        (target.view === "settings" || account.requests.length > 0),
    );
  const pending = accounts.find((account) =>
    account.requests.some(
      (request) => request.phase !== "notice" && !hidden.has(requestKey(account, request)),
    ),
  );
  const first = pending?.requests.find((request) => request.phase !== "notice");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Pin the foreground dialog to its account until it resolves, even when the user switches windows.
  useEffect(() => {
    if (selected || useTarget.getState().target !== target) return;
    if (focused && pending && first)
      openQuotaProtection(
        pending.environmentId,
        first.instanceId,
        pending.state.accountKey,
        "requests",
      );
    else if (target) useTarget.setState({ target: null });
  }, [selected, target, pending, first, focused]);
  const close = () => {
    if (!selected || useTarget.getState().target !== target) return;
    setHidden((previous) => {
      const next = new Set<string>();
      for (const account of accounts) {
        for (const request of account.requests) {
          const key = requestKey(account, request);
          if ((account === selected && target?.view === "requests") || previous.has(key))
            next.add(key);
        }
      }
      return next;
    });
    useTarget.setState({ target: null });
  };
  return (
    <>
      {accounts.map((account) =>
        account.requests.length &&
        account.requests.every((request) => request.phase === "notice") &&
        account !== selected &&
        account.requests.some((request) => !hidden.has(requestKey(account, request))) ? (
          <QuotaNotice key={account.key} account={account} focused={focused} />
        ) : null,
      )}
      {selected && target && (
        <AccountDialog account={selected} target={target} key={selected.key} close={close} />
      )}
    </>
  );
}
