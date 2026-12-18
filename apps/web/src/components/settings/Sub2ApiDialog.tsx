import { useAtomValue } from "@effect/atom-react";
import {
  normalizeSub2ApiUrl,
  type EnvironmentId,
  type ProviderDriverKind,
  type Sub2ApiProbeResult,
  type Sub2ApiWireApi,
} from "@t3tools/contracts";
import { sub2ApiSummary } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { WizardHeader, WizardPanel, WizardFooter, WizardPopup } from "../ui/wizard";

export function Sub2ApiDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly driver: ProviderDriverKind;
  readonly initialUrl?: string;
  readonly initialModel?: string | null;
  readonly initialWireApi?: Sub2ApiWireApi | undefined;
  readonly name: string;
  readonly onBack?: () => void;
  readonly onClose: () => void;
  readonly onSave: (
    name: string,
    config: {
      sub2apiUrl: string;
      sub2apiAllowHttp: boolean;
      sub2apiKey: string;
      sub2apiModel: string;
      sub2apiWireApi?: Sub2ApiWireApi;
      customModels?: readonly string[];
    },
  ) => Promise<boolean>;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = props;
  const canProbe = useAtomValue(serverEnvironment.probeSub2Api.permissionAtom(environmentId));
  const probe = useAtomCommand(serverEnvironment.probeSub2Api, { reportFailure: false });
  const [name, setName] = useState(props.name);
  const [address, setAddress] = useState(props.initialUrl ?? "");
  const [key, setKey] = useState("");
  const [allowHttp, setAllowHttp] = useState(false);
  const [wireApi, setWireApi] = useState<Sub2ApiWireApi>(props.initialWireApi ?? "responses");
  const [model, setModel] = useState("");
  const [result, setResult] = useState<Sub2ApiProbeResult>();
  const [busy, setBusy] = useState<"test" | "save">();
  const [failed, setFailed] = useState(false);
  const url = normalizeSub2ApiUrl(address.trim());
  const http = url?.startsWith("http://") === true;
  const apiKey = key.trim();
  const ready = !!url && !!apiKey && (!http || allowHttp) && canProbe && !busy;
  const tested = result && !result.error;
  const summary = sub2ApiSummary(result?.usageLimits, m);
  const reset = () => {
    setFailed(false);
    setResult(undefined);
    setModel("");
  };
  const test = async () => {
    if (!ready || !url) return;
    reset();
    setBusy("test");
    const reply = await probe({ environmentId, input: { url, apiKey, allowHttp } });
    setBusy(undefined);
    if (reply._tag !== "Success") {
      setResult({ models: [], error: "unavailable" });
      return;
    }
    setResult(reply.value);
    const preferred = reply.value.models.find((id) =>
      props.driver === "codex" ? /^(gpt-|o\d|codex)/iu.test(id) : /^claude-/iu.test(id),
    );
    setModel(
      props.initialModel &&
        (reply.value.models.length === 0 || reply.value.models.includes(props.initialModel))
        ? props.initialModel
        : (preferred ?? reply.value.models[0] ?? ""),
    );
  };
  const save = async () => {
    if (!ready || !url || !tested || !model.trim() || !name.trim()) return;
    setBusy("save");
    const saved = await props.onSave(name.trim(), {
      sub2apiUrl: url,
      sub2apiAllowHttp: http && allowHttp,
      sub2apiKey: apiKey,
      sub2apiModel: model.trim(),
      ...(props.driver === "codex" && (wireApi === "chat" || props.initialWireApi === "chat")
        ? { sub2apiWireApi: wireApi }
        : {}),
      ...(!result.models.length ? { customModels: [model.trim()] } : {}),
    });
    setBusy(undefined);
    if (saved) props.onClose();
    else setFailed(true);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && busy !== "save") props.onClose();
      }}
    >
      <WizardPopup>
        <WizardHeader
          title={gt`Connect Sub2API`}
          // oxlint-disable-next-line t3code/no-untranslated-copy -- Product name.
          description="Sub2API"
        />
        <WizardPanel>
          <div className="grid gap-4 text-sm">
            <label className="grid gap-1.5">
              <T>Display name</T>
              <Input
                value={name}
                disabled={!!busy}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label className="grid gap-1.5">
              <T>Base URL</T>
              <Input
                type="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://example.com"
                value={address}
                disabled={!!busy}
                onChange={(event) => {
                  setAddress(event.target.value);
                  setAllowHttp(false);
                  reset();
                }}
              />
            </label>
            {address.trim() && !url ? (
              <p className="text-xs text-error-foreground">
                <T>Enter an HTTP or HTTPS URL without credentials, query or fragment.</T>
              </p>
            ) : null}
            {http ? (
              <label className="flex items-start gap-2 rounded-lg border border-warning/25 bg-warning-surface p-3 text-xs text-warning-foreground">
                <Checkbox
                  checked={allowHttp}
                  disabled={!!busy}
                  onCheckedChange={(value) => {
                    setAllowHttp(value === true);
                    reset();
                  }}
                />
                <T>I understand that HTTP sends my API key and conversations without encryption.</T>
              </label>
            ) : null}
            <label className="grid gap-1.5">
              <T>API key</T>
              <Input
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                value={key}
                disabled={!!busy}
                onChange={(event) => {
                  setKey(event.target.value);
                  reset();
                }}
              />
            </label>
            {props.driver === "codex" ? (
              <div className="grid gap-1.5">
                <span className="text-sm">
                  <T>API protocol</T>
                </span>
                <Select
                  value={wireApi}
                  onValueChange={(value) => {
                    if (value === "responses" || value === "chat") setWireApi(value);
                  }}
                  disabled={!!busy}
                >
                  <SelectTrigger aria-label={gt`API protocol`}>
                    <SelectValue>
                      {wireApi === "chat"
                        ? gt`Chat Completions (/v1/chat/completions)`
                        : gt`Responses API (/v1/responses)`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    <SelectItem value="responses">{gt`Responses API (/v1/responses)`}</SelectItem>
                    <SelectItem value="chat">
                      {gt`Chat Completions (/v1/chat/completions)`}
                    </SelectItem>
                  </SelectPopup>
                </Select>
                {wireApi === "chat" ? (
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Use Chat Completions for third-party or open-source models that reject the
                      Responses API.
                    </T>
                  </p>
                ) : null}
              </div>
            ) : null}
            {tested ? (
              <div className="grid min-w-0 gap-2">
                <span className="text-xs text-muted-foreground" role="status">
                  {summary?.detail ??
                    (result.usageLimits?.windows.length
                      ? gt`Connection successful`
                      : gt`Connected. No usage data available.`)}
                </span>
                {result.models.length ? (
                  <Select
                    value={model}
                    onValueChange={(value) => value && setModel(value)}
                    disabled={!!busy}
                  >
                    <SelectTrigger aria-label={gt`Default model`}>
                      <SelectValue>{model}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {result.models.map((id) => (
                        <SelectItem value={id} key={id}>
                          {id}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                ) : (
                  <label className="grid gap-1.5">
                    <T>Model ID</T>
                    <Input
                      value={model}
                      disabled={!!busy}
                      onChange={(event) => setModel(event.target.value)}
                    />
                  </label>
                )}
              </div>
            ) : null}
            {failed || result?.error ? (
              <p role="alert" className="text-xs text-error-foreground">
                {failed
                  ? gt`The settings update failed.`
                  : result?.error === "unauthorized"
                    ? gt`Sub2API rejected this API key.`
                    : gt`Could not connect. Check the URL and API key.`}
              </p>
            ) : null}
          </div>
        </WizardPanel>
        <WizardFooter
          leading={
            <Button variant="ghost" disabled={!!busy} onClick={props.onBack ?? props.onClose}>
              {props.onBack ? gt`Back` : gt`Cancel`}
            </Button>
          }
        >
          <Button variant="outline" disabled={!ready} onClick={() => void test()}>
            {busy === "test" ? gt`Testing…` : gt`Test connection`}
          </Button>
          <Button
            disabled={!ready || !tested || !name.trim() || !model.trim()}
            onClick={() => void save()}
          >
            {props.initialUrl ? gt`Save` : gt`Add instance`}
          </Button>
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}
