import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarNavigationSettings } from "./SidebarNavigationSettings";

const STORAGE_KEY = "t3code.hiddenNavigationEntries";

function withCleanHiddenEntries(): Disposable {
  localStorage.removeItem(STORAGE_KEY);
  return {
    [Symbol.dispose]() {
      localStorage.removeItem(STORAGE_KEY);
    },
  };
}

describe("SidebarNavigationSettings", () => {
  it("starts with all links hidden and restores that default after enabling a link", async () => {
    using _cleanup = withCleanHiddenEntries();
    await page.viewport(900, 600);
    await using screen = await render(<SidebarNavigationSettings />);

    const trigger = screen.getByRole("button", { name: "Navigation entries: 0 of 3 on" });
    const resetButton = screen.getByRole("button", { name: "Reset Navigation entries to default" });
    await expect.element(trigger).toBeVisible();
    await expect.element(resetButton).not.toBeInTheDocument();
    await userEvent.click(trigger);

    for (const name of ["Pull requests", "Issues", "Usage"]) {
      await expect
        .element(page.getByRole("menuitemcheckbox", { name }))
        .toHaveAttribute("aria-checked", "false");
    }
    const issuesItem = page.getByRole("menuitemcheckbox", { name: "Issues" });
    await userEvent.click(issuesItem);
    await expect.element(issuesItem).toHaveAttribute("aria-checked", "true");

    await expect
      .element(screen.getByRole("button", { name: "Navigation entries: 1 of 3 on" }))
      .toBeVisible();

    await userEvent.keyboard("{Escape}");
    await expect.element(resetButton).toBeVisible();
    await userEvent.click(resetButton);

    await expect.element(trigger).toBeVisible();
    await expect.element(resetButton).not.toBeInTheDocument();
  });
});
