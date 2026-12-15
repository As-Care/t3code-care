import { OPTIONAL_NAVIGATION_ENTRIES } from "@t3tools/client-runtime/navigation-entries";
import * as Schema from "effect/Schema";
import { useLocalStorage } from "./useLocalStorage";

const HiddenNavigationEntries = Schema.Array(Schema.Literals(OPTIONAL_NAVIGATION_ENTRIES));
const DEFAULT_HIDDEN_ENTRIES: typeof HiddenNavigationEntries.Type = OPTIONAL_NAVIGATION_ENTRIES;

export function useHiddenNavigationEntries() {
  const [hidden, setHidden] = useLocalStorage(
    "t3code.hiddenNavigationEntries",
    DEFAULT_HIDDEN_ENTRIES,
    HiddenNavigationEntries,
  );
  const visibleCount = OPTIONAL_NAVIGATION_ENTRIES.filter(
    (entry) => !hidden.includes(entry),
  ).length;
  return { hidden, setHidden, visibleCount, reset: () => setHidden(DEFAULT_HIDDEN_ENTRIES) };
}
