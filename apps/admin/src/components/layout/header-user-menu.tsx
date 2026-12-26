import { useEffect, useState } from "react";
import { Link, useLocation } from "@tanstack/react-router";
import {
  Check,
  ChevronDown,
  CircleHelp,
  CircleUser,
  Download,
  KeyRound,
  Languages,
  LogOut,
  Monitor,
  Moon,
  Palette,
  Sun,
  Trash2,
  UserCog,
} from "lucide-react";
import useDialogState from "@/hooks/use-dialog-state";
import { useAuthStore } from "@/stores/auth-store";
import { useTheme } from "@/context/theme-provider";
import { useAdminLanguage } from "@/lib/language";
import { PersonAvatar } from "@/components/person-avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SignOutDialog } from "@/components/sign-out-dialog";
import { PurgeCacheDialogs } from "@/features/cache-purge/components/purge-all-cache-button";
import { usePwaInstall } from "@/lib/pwa";
import { toast } from "sonner";
import { useAttendanceClockApplicability } from "@/features/hr-attendance/hooks";
import { useIsMobile } from "@/hooks/use-mobile";

const THEME_OPTIONS = [
  { value: "system", label: "System", icon: Monitor },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "light", label: "Light", icon: Sun },
] as const;

/**
 * The single account entry point: top-right header user widget
 * (StackMate/Neon pattern). Identity is real session/API data; the menu
 * contains only user-profile options — never panel, store, billing or
 * app settings. Theme lives here (System/Dark/Light), not as a
 * standalone header toggle. One utility exception: the labelled
 * superadmin "Purge cache" entry lives here at every size (the old
 * floating edge trash tab is gone — cycle-7 lane A).
 */
export function HeaderUserMenu({
  placement = "header",
}: {
  placement?: "header" | "sidebar";
}) {
  const isMobile = useIsMobile();
  // Clock applicability (HR entitlement + linked Employee profile + app
  // attendance allowed), cached per host+account so the right widget
  // paints first — no account/clock swap on reload. Applicable: mobile
  // account moves to the sidebar bottom, clock pill takes the header.
  // Not applicable (no HR, or HR but no Employee record): account stays
  // in the header on mobile too, no empty bordered space.
  const { applicable, employee } = useAttendanceClockApplicability();
  const active =
    placement === "sidebar"
      ? isMobile && applicable === true
      : !isMobile || applicable === false;
  const [open, setOpen] = useDialogState();
  const [menuOpen, setMenuOpen] = useState(false);
  const pathname = useLocation({ select: (location) => location.pathname });
  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);
  const { language, setLanguage } = useAdminLanguage();
  const [purgeOpen, setPurgeOpen] = useState(false);
  const user = useAuthStore((s) => s.auth.user);
  const { theme, setTheme } = useTheme();
  const pwaInstall = usePwaInstall();

  const email = user?.email || "";
  const role = user?.role || "admin";


  const fullName = [
    employee?.betterAuthUser?.name,
    [user?.firstName, user?.lastName].filter(Boolean).join(" "),
  ]
    .map((n) => n?.trim())
    .find((n) => !!n);
  const displayName = fullName || email.split("@")[0] || "Account";
  const initials = displayName.slice(0, 2).toUpperCase();
  // Custom photo first, Gravatar second (d=404 -> Radix shows initials),
  // initials last — same chain as the console avatar.
  const avatarImage = employee?.betterAuthUser?.image || undefined;
  // Tenant-facing role names: internal keys (superadmin = the store
  // owner) never surface as jargon in the account menu.
  const roleLabel =
    role === "superadmin"
      ? "Owner"
      : role === "admin"
        ? "Admin"
        : String(role).replace(/_/g, " ");
  const subtitle = employee
    ? employee.designation?.name || roleLabel
    : roleLabel;

  // Make the advertised ⇧⌘Q shortcut real instead of decorative.
  useEffect(() => {
    if (!active) return;
    function onKey(e: KeyboardEvent) {
      if (e.shiftKey && e.metaKey && e.key.toLowerCase() === "q") {
        e.preventDefault();
        setOpen(true);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setOpen, active]);

  // First visit on mobile, applicability not known yet: the header
  // clock slot already shows a same-size skeleton; the sidebar holds a
  // same-height placeholder so the account never paints in a spot it
  // will vacate.
  if (isMobile && applicable === null) {
    return placement === "sidebar" ? (
      <div
        data-account-placement-skeleton
        aria-hidden="true"
        className="h-10 w-full animate-pulse rounded-md bg-muted/80"
      />
    ) : null;
  }

  if (!active) return null;

  return (
    <>
      <DropdownMenu modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            aria-label="Account menu"
            title={displayName}
            className={
              placement === "sidebar"
                ? "h-10 w-full justify-start gap-2 rounded-md px-2 hover:bg-accent data-[state=open]:bg-accent"
                : "h-10 min-w-10 shrink-0 justify-center gap-1.5 rounded-md px-1 hover:bg-accent data-[state=open]:bg-accent sm:h-8 sm:min-w-0 sm:px-1.5"
            }
          >
            <PersonAvatar
              name={displayName}
              email={email}
              imageUrl={avatarImage}
              className="size-6 shrink-0 rounded-md border border-border/70"
              fallbackClassName="rounded-md bg-primary-soft text-[10px] font-bold text-primary-ink"
              fallback={initials}
            />
            {/* Desktop shows a full reasonable name (the old max-w-32 cut
                "Features Test Store" mid-word at 1412px); the flexible
                header middle/search shrinks instead. Mobile stays
                avatar-only, title/aria carry the full name. */}
            <span
              className={
                placement === "sidebar"
                  ? "min-w-0 flex-1 truncate text-start text-[13px] font-medium text-ink"
                  : "hidden max-w-32 truncate text-[13px] font-medium text-ink md:block lg:max-w-44"
              }
            >
              {displayName}
            </span>
            <ChevronDown
              className={
                placement === "sidebar"
                  ? "size-3.5 shrink-0 text-ink-muted"
                  : "hidden size-3.5 shrink-0 text-ink-muted md:block"
              }
              aria-hidden
            />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          sideOffset={6}
          collisionPadding={8}
          className="w-[min(320px,calc(100vw-16px))] rounded-md border-border/80 p-1 shadow-md"
        >
          <DropdownMenuLabel className="p-0 font-normal">
            <div className="flex items-center gap-2.5 px-2.5 py-2 text-start">
              <PersonAvatar
                name={displayName}
                email={email}
                imageUrl={avatarImage}
                className="size-10 shrink-0 rounded-md border border-border/70"
                fallbackClassName="rounded-md bg-primary-soft text-xs font-bold text-primary-ink"
                fallback={initials}
              />
              <div className="grid min-w-0 flex-1 text-start leading-tight">
                <span
                  title={displayName}
                  className="truncate text-sm font-semibold text-foreground"
                >
                  {displayName}
                </span>
                {email && (
                  <span
                    title={email}
                    className="truncate text-xs text-muted-foreground"
                  >
                    {email}
                  </span>
                )}
                <span className="mt-1 flex min-w-0 flex-wrap items-center gap-1 text-[10px] font-medium text-muted-foreground">
                  <span className="rounded bg-muted px-1.5 py-0.5 capitalize">
                    {subtitle}
                  </span>
                  {employee?.employeeId &&
                    !/shadow|synthetic|synth/i.test(employee.employeeId) && (
                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono">
                        {employee.employeeId}
                      </span>
                    )}
                </span>
              </div>
            </div>
          </DropdownMenuLabel>

          <DropdownMenuSeparator className="bg-border/60" />

          <DropdownMenuGroup className="space-y-0.5 p-0.5">
            {/* One profile entry, never My Profile + Profile together. */}
            {employee ? (
              <DropdownMenuItem
                asChild
                className="rounded px-2.5 py-2 text-[13px]"
              >
                <Link to="/op/my-profile">
                  <CircleUser className="size-4" />
                  My Profile
                </Link>
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem
                asChild
                className="rounded px-2.5 py-2 text-[13px]"
              >
                <Link to="/op/settings/personal" search={{ section: "profile" }}>
                  <UserCog className="size-4" />
                  Profile
                </Link>
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              asChild
              className="rounded px-2.5 py-2 text-[13px]"
            >
              <Link to="/op/settings/personal" search={{ section: "security" }}>
                <KeyRound className="size-4" />
                Account &amp; Security
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem
              asChild
              className="rounded px-2.5 py-2 text-[13px]"
            >
              <Link
                to="/op/settings/personal"
                search={{ section: "preferences" }}
              >
                <Palette className="size-4" />
                Preferences
              </Link>
            </DropdownMenuItem>
            {(pwaInstall.canPrompt || pwaInstall.showIosGuidance) && (
              <DropdownMenuItem
                className="rounded px-2.5 py-2 text-[13px]"
                onSelect={(event) => {
                  event.preventDefault();
                  if (pwaInstall.canPrompt) {
                    void pwaInstall.promptInstall();
                  } else {
                    toast.info(
                      "Tap Share, then Add to Home Screen to install this admin app.",
                    );
                  }
                }}
              >
                <Download className="size-4" />
                Install app
              </DropdownMenuItem>
            )}
            {role === "superadmin" && (
              <DropdownMenuItem
                className="rounded px-2.5 py-2 text-[13px]"
                onSelect={() => setPurgeOpen(true)}
              >
                <Trash2 className="size-4" />
                Purge cache
              </DropdownMenuItem>
            )}
            {/* Help lives here too: below sm the header help icon is
                hidden for the 360px budget, so this is its entry. */}
            <DropdownMenuItem
              asChild
              className="rounded px-2.5 py-2 text-[13px]"
            >
              <Link
                to={
                  typeof pathname === "string" && pathname.startsWith("/mon")
                    ? "/mon/help-center"
                    : "/op/help-center"
                }
              >
                <CircleHelp className="size-4" />
                Help
              </Link>
            </DropdownMenuItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger className="rounded px-2.5 py-2 text-[13px]">
                <Languages className="size-4" />
                Language
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent
                data-testid="language-options"
                collisionPadding={8}
                className="min-w-40 rounded-md p-1"
              >
                <DropdownMenuItem
                  onSelect={() => setLanguage("en")}
                  className="rounded px-2.5 py-2 text-[13px]"
                >
                  English
                  {language === "en" && <Check className="ms-auto size-4" />}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => setLanguage("bn")}
                  className="rounded px-2.5 py-2 text-[13px]"
                >
                  বাংলা
                  {language === "bn" && <Check className="ms-auto size-4" />}
                </DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger className="rounded px-2.5 py-2 text-[13px]">
                <Sun className="size-4" />
                Theme
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent
                data-testid="theme-options"
                collisionPadding={8}
                className="min-w-40 rounded-md p-1"
              >
                {THEME_OPTIONS.map(({ value, label, icon: Icon }) => (
                  <DropdownMenuItem
                    key={value}
                    onSelect={() => setTheme(value)}
                    className="rounded px-2.5 py-2 text-[13px]"
                  >
                    <Icon className="size-4" />
                    {label}
                    {theme === value && <Check className="ms-auto size-4" />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuGroup>

          <DropdownMenuSeparator className="bg-border/60" />

          <div className="p-0.5">
            <DropdownMenuItem
              variant="destructive"
              onClick={() => setOpen(true)}
              className="rounded px-2.5 py-2 text-[13px]"
            >
              <LogOut className="size-4" />
              Sign out
              <span className="ms-auto text-[10px] opacity-70">⇧⌘Q</span>
            </DropdownMenuItem>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>

      <SignOutDialog open={!!open} onOpenChange={setOpen} />
      {/* Outside the dropdown: closing the menu must not unmount the
          purge confirmation/result dialogs. */}
      <PurgeCacheDialogs open={purgeOpen} onOpenChange={setPurgeOpen} />
    </>
  );
}
