import type { ProviderDriverKind } from "@t3tools/contracts";
import type * as Path from "effect/Path";

export function sub2ApiHome(
  path: Path.Path,
  stateDir: string,
  driver: ProviderDriverKind,
  instanceId: string,
) {
  return path.join(stateDir, "sub2api", driver, `instance-${encodeURIComponent(instanceId)}`);
}
