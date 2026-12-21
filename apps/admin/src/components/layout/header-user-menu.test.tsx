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
// Pin desktop: header placement active at desktop width;
// pin desktop so the header widget renders in the test viewport.
const viewport = vi.hoisted(() => ({ isMobile: false }));
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => viewport.isMobile,
}));
vi.mock("@/components/sign-out-dialog", () => ({
  SignOutDialog: () => null,
}));

const mockProfile = vi.hoisted(() => vi.fn());
const mockApplicability = vi.hoisted(() => vi.fn());
vi.mock("@/features/hr-attendance/hooks", () => ({
  useAttendanceClockApplicability: () => ({
    applicable: mockApplicability(),
    employee: mockProfile(),
    hasHr: true,
  }),
}));

import { HeaderUserMenu } from "./header-user-menu";
import { ThemeProvider } from "@/context/theme-provider";
import { useAuthStore } from "@/stores/auth-store";

function wrap(placement: "header" | "sidebar" = "header") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <HeaderUserMenu placement={placement} />
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

describe("HeaderUserMenu", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    viewport.isMobile = false;
    mockApplicability.mockReturnValue(true);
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
    const nameSpan = trigger.element().querySelector(".lg\\:max-w-44");
    expect(nameSpan).not.toBeNull();
    expect(nameSpan?.className).toContain("lg:max-w-44");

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

  it("mobile + clock applicable: account only in the sidebar bottom", async () => {
    viewport.isMobile = true;
    mockApplicability.mockReturnValue(true);
    const header = await wrap("header");
    expect(
      header.container.querySelector('[aria-label="Account menu"]'),
    ).toBeNull();
    const sidebar = await wrap("sidebar");
    expect(
      sidebar.container.querySelector('[aria-label="Account menu"]'),
    ).not.toBeNull();
  });

  it("mobile + HR but no Employee profile (not applicable): account stays in the header", async () => {
    viewport.isMobile = true;
    mockApplicability.mockReturnValue(false);
    mockProfile.mockReturnValue(null);
    const header = await wrap("header");
    expect(
      header.container.querySelector('[aria-label="Account menu"]'),
    ).not.toBeNull();
    const sidebar = await wrap("sidebar");
    expect(
      sidebar.container.querySelector('[aria-label="Account menu"]'),
    ).toBeNull();
  });

  it("mobile + applicability unknown: no account paints in either spot", async () => {
    viewport.isMobile = true;
    mockApplicability.mockReturnValue(null);
    const header = await wrap("header");
    expect(
      header.container.querySelector('[aria-label="Account menu"]'),
    ).toBeNull();
    const sidebar = await wrap("sidebar");
    expect(
      sidebar.container.querySelector('[aria-label="Account menu"]'),
    ).toBeNull();
    expect(
      sidebar.container.querySelector("[data-account-placement-skeleton]"),
    ).not.toBeNull();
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
