import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { userEvent } from "vitest/browser";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => ({ href: "/admin/op/overview", pathname: "/op/overview" }),
  Link: ({ to, search, children, ...rest }: any) => (
    <a
      href={`${to}${search?.section ? `?section=${search.section}` : ""}`}
      {...rest}
    >
      {children}
    </a>
  ),
}));
// Header placement is desktop-only (mobile instance lives in the sidebar);
// pin desktop so the header widget renders in the test viewport.
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/sign-out-dialog", () => ({
  SignOutDialog: () => null,
}));

const mockProfile = vi.hoisted(() => vi.fn());
vi.mock("@/features/hr-attendance/hooks", () => ({
  useMyHrProfileQuery: () => ({ data: mockProfile() }),
}));

import { HeaderUserMenu } from "./header-user-menu";
import { ThemeProvider } from "@/context/theme-provider";
import { useAuthStore } from "@/stores/auth-store";

function wrap() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <HeaderUserMenu />
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

describe("HeaderUserMenu", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.getState().auth.setUser({
      id: "u-1",
      email: "rahim@ecomate.com",
      role: "employee",
      firstName: "Rahim",
      lastName: "Ahmed",
      permissions: [],
    });
    mockProfile.mockReturnValue({
      id: "emp-1",
      employeeId: "EMP-001",
      designation: { name: "Operations Executive" },
      betterAuthUser: {
        name: "Rahim Ahmed",
        email: "rahim@ecomate.com",
        image: null,
      },
    });
  });

  it("shows only user-profile options with employee identity and inline theme options", async () => {
    const screen = await wrap();
    const trigger = screen.getByRole("button", { name: "Account menu" });
    // Mobile: avatar-only (name/chevron hidden below md).
    expect(trigger.element().querySelector(".md\\:block")).not.toBeNull();
    // Desktop name allocation fits a full reasonable store/user name —
    // never the old max-w-32 that truncated mid-word at 1412px.
    const nameSpan = trigger.element().querySelector(".lg\\:max-w-60");
    expect(nameSpan).not.toBeNull();
    expect(nameSpan?.className).not.toContain("max-w-32");

    await userEvent.click(trigger);

    await expect.element(screen.getByText("rahim@ecomate.com")).toBeVisible();
    await expect
      .element(screen.getByText("Operations Executive"))
      .toBeVisible();
    await expect.element(screen.getByText("EMP-001")).toBeVisible();
    await expect
      .element(screen.getByRole("menuitem", { name: /My Profile/ }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("menuitem", { name: /^Profile/ }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("menuitem", { name: /Account & Security/ }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("menuitem", { name: /Preferences/ }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("menuitem", { name: /Sign out/ }))
      .toBeVisible();

    const menuText = document.body.textContent || "";
    expect(menuText).not.toContain("Plan & Usage");
    expect(menuText).not.toContain("System Settings");
    expect(menuText).not.toContain("Billing");

    const profileLink = screen
      .getByRole("menuitem", { name: /^Profile/ })
      .element() as HTMLAnchorElement;
    expect(profileLink.getAttribute("href")).toBe(
      "/op/settings/personal?section=profile",
    );
    const securityLink = screen
      .getByRole("menuitem", { name: /Account & Security/ })
      .element() as HTMLAnchorElement;
    expect(securityLink.getAttribute("href")).toBe(
      "/op/settings/personal?section=security",
    );

    // Theme expands inline inside the account menu (no fly-out submenu
    // to land offscreen), and expanding keeps the menu open.
    await userEvent.click(screen.getByRole("menuitem", { name: /Theme/ }));
    await expect
      .element(screen.getByRole("menuitem", { name: /System/ }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("menuitem", { name: /Dark/ }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("menuitem", { name: /Light/ }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("menuitem", { name: /Sign out/ }))
      .toBeVisible();

    await userEvent.click(screen.getByRole("menuitem", { name: /Dark/ }));
    await vi.waitFor(() => {
      expect(document.documentElement.classList.contains("dark")).toBe(true);
    });
  });

  it("expands theme inline so every option is reachable and selectable", async () => {
    const screen = await wrap();

    await userEvent.click(screen.getByRole("button", { name: "Account menu" }));
    const themeItem = screen.getByRole("menuitem", { name: /Theme/ });
    await userEvent.click(themeItem);

    // The menu content is portalled to document.body, so query there —
    // screen.container never contains it.
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-testid="theme-options"]'),
      ).not.toBeNull();
    });
    expect(themeItem.element().getAttribute("aria-expanded")).toBe("true");
    for (const label of ["System", "Dark", "Light"]) {
      await expect
        .element(screen.getByRole("menuitem", { name: new RegExp(label) }))
        .toBeVisible();
    }

    // Collapsing and re-expanding works without closing the account menu.
    await userEvent.click(themeItem);
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-testid="theme-options"]'),
      ).toBeNull();
    });
    await expect
      .element(screen.getByRole("menuitem", { name: /Sign out/ }))
      .toBeVisible();
    await userEvent.click(themeItem);
    await expect
      .element(screen.getByRole("menuitem", { name: /Light/ }))
      .toBeVisible();

    await userEvent.click(screen.getByRole("menuitem", { name: /Light/ }));
    await vi.waitFor(() => {
      expect(document.documentElement.classList.contains("light")).toBe(true);
      expect(document.documentElement.classList.contains("dark")).toBe(false);
    });
  });
});
