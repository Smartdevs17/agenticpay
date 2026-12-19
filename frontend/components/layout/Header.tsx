"use client";

import { useEffect, useState } from "react";
import { useAuthStore } from "@/store/useAuthStore";
import { useRouter, usePathname } from "next/navigation";
import { useThemeStore } from "@/store/useThemeStore";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import {
  Bell,
  LogOut,
  User,
  Settings,
  Sun,
  Moon,
  Clock,
  Menu,
  Search,
  RefreshCw,
  CloudOff,
} from "lucide-react";
import { toast } from "sonner";
import { useDisconnect, useAccount } from "wagmi";
import { web3auth } from "@/lib/web3auth";
import {
  Breadcrumb,
  BreadcrumbList,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { getDashboardBreadcrumbs } from "@/lib/breadcrumbs";
import { ThemeSettingsModal } from "@/components/theme/ThemeSettingsModal";
import { TimezoneSettingsModal } from "@/components/settings/TimezoneSettingsModal";
import { getBrowserTimeZone, isValidTimeZone } from "@/lib/utils";
import { CommandMenu } from "./CommandMenu";
import { useCommandStore } from "@/store/useCommandStore";
import { useOfflineStatus } from "@/components/offline/OfflineProvider";
import { LanguageSwitcher } from "@/components/language/LanguageSwitcher";
import { CopyButton } from "@/components/ui/copy-button";
import { InAppNotificationPanel } from "@/components/notifications/InAppNotificationPanel";

/* ---------------- NETWORK INDICATOR ---------------- */

const NetworkIndicator = () => {
  const { chain, isConnected } = useAccount();

  if (!isConnected) return null;

  if (!chain) {
    return (
      <div className="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-red-100 text-red-700 text-[10px] sm:text-xs font-bold border border-red-200 uppercase tracking-tight">
        <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse"></span>
        Error
      </div>
    );
  }

  const isTestnet = chain.testnet === true;
  const bgColor = isTestnet
    ? "bg-amber-100 border-amber-200 text-amber-700 dark:bg-amber-900/20 dark:text-amber-400 dark:border-amber-800/50"
    : "bg-green-100 border-green-200 text-green-700 dark:bg-green-900/20 dark:text-green-400 dark:border-green-800/50";
  const dotColor = isTestnet ? "bg-amber-500" : "bg-green-500";

  return (
    <div className={`flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-[10px] sm:text-xs font-bold uppercase tracking-tight ${bgColor}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${dotColor}`}></span>
      <span className="truncate max-w-[60px] sm:max-w-none">{chain.name}</span>
    </div>
  );
};

export function Header({ onMenuClick }: { onMenuClick: () => void }) {
  const { name, address, timezone, logout, setTimezone, email } = useAuthStore();
  const { isDark, mode, setIsDark } = useThemeStore();
  const { open: openSearch } = useCommandStore();
  const { disconnect } = useDisconnect();
  const { isOnline, queueLength, isSyncing } = useOfflineStatus();
  const router = useRouter();
  const pathname = usePathname();
  const breadcrumbs = getDashboardBreadcrumbs(pathname);
  const [themeSettingsOpen, setThemeSettingsOpen] = useState(false);
  const [timezoneSettingsOpen, setTimezoneSettingsOpen] = useState(false);

  useEffect(() => {
    if (!timezone) {
      const detectedTimeZone = getBrowserTimeZone();
      if (detectedTimeZone && isValidTimeZone(detectedTimeZone)) {
        setTimezone(detectedTimeZone);
      }
    }
  }, [setTimezone, timezone]);

  const handleLogout = async () => {
    disconnect();
    if (web3auth) await web3auth.logout();
    logout();
    toast.success("Logged out successfully");
    router.push("/auth");
  };

  const handleManualToggle = () => {
    const next = !isDark;
    setIsDark(next);
    document.documentElement.classList.toggle("dark", next);
  };

  const initials =
    name
      ?.split(" ")
      .map((part) => part[0])
      .join("")
      .toUpperCase()
      .slice(0, 2) || "U";
  const shortAddress = address
    ? `${address.slice(0, 6)}...${address.slice(-4)}`
    : "Not connected";
  const showOfflineBadge = !isOnline || queueLength > 0 || isSyncing;

  return (
    <>
      <header className="sticky top-0 z-30 w-full border-b border-gray-200 bg-white/80 backdrop-blur-sm dark:border-gray-700/60 dark:bg-gray-900/80">
        <div className="flex h-16 items-center justify-between px-4 sm:px-6">
          {/* LEFT */}
          <div className="flex items-center gap-2 sm:gap-4">
            <Button variant="ghost" size="icon" className="md:hidden -ml-2" onClick={onMenuClick}>
              <Menu className="h-5 w-5" />
            </Button>
            <div className="flex flex-col sm:flex-row sm:items-baseline sm:gap-3">
              <h1 className="text-base sm:text-xl font-bold bg-gradient-to-r from-blue-600 to-purple-600 bg-clip-text text-transparent truncate max-w-[100px] sm:max-w-none">
                Dashboard
              </h1>
            </div>
          </div>

          {/* RIGHT */}
          <div className="flex items-center gap-1.5 sm:gap-3">
            {showOfflineBadge && (
              <div className="hidden sm:flex items-center gap-2 rounded-full border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-900 dark:bg-amber-900/20 dark:text-amber-400 dark:border-amber-800/50">
                {isSyncing ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <CloudOff className="h-3.5 w-3.5" />
                )}
                <span>
                  {isSyncing
                    ? `Syncing ${queueLength}`
                    : !isOnline
                      ? `Offline${queueLength > 0 ? ` - ${queueLength} queued` : ""}`
                      : `${queueLength} queued`}
                </span>
              </div>
            )}

            <NetworkIndicator />

            {address && (
              <div className="hidden md:flex items-center gap-1 rounded-lg border border-gray-200 bg-gray-50 px-2 py-1 dark:border-gray-700 dark:bg-gray-800/80">
                <span className="text-[10px] font-mono text-gray-600 dark:text-gray-400 max-w-[120px] truncate">
                  {shortAddress}
                </span>
                <CopyButton value={address} label="Wallet address copied" className="h-7 w-7" />
              </div>
            )}

            <LanguageSwitcher />

            <div className="hidden sm:block">
              <CommandMenu />
            </div>

            <Button variant="ghost" size="icon" className="sm:hidden" onClick={openSearch}>
              <Search className="h-4 w-4 text-gray-500" />
            </Button>

            {/* Issue #1810: In-app notification panel with Suspense batching */}
            {address && (
              <div className="hidden sm:block">
                <InAppNotificationPanel userId={address} />
              </div>
            )}

            <Button
              variant="ghost"
              size="icon"
              className="relative flex h-9 w-9"
              onClick={mode === "manual" ? handleManualToggle : undefined}
              title={
                mode === "manual"
                  ? isDark
                    ? "Switch to light mode"
                    : "Switch to dark mode"
                  : `Auto: ${mode} mode`
              }
            >
              {isDark ? (
                <Moon className="h-4 w-4 text-gray-500 dark:text-gray-400" />
              ) : (
                <Sun className="h-4 w-4 text-gray-500 dark:text-gray-400" />
              )}
              {mode !== "manual" && (
                <span className="absolute -bottom-0.5 -right-0.5 flex h-3 w-3 items-center justify-center rounded-full bg-primary">
                  <Clock className="h-2 w-2 text-primary-foreground" />
                </span>
              )}
            </Button>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" className="flex items-center gap-2 h-9 px-1.5 sm:px-2 rounded-full sm:rounded-lg">
                  <Avatar className="h-7 w-7 sm:h-8 sm:w-8">
                    <AvatarFallback className="bg-gradient-to-r from-blue-500 to-purple-500 text-white text-[10px] sm:text-xs">{initials}</AvatarFallback>
                  </Avatar>
                  <div className="hidden lg:block text-left">
                    <p className="text-xs font-semibold text-gray-900 dark:text-gray-100">{name || "User"}</p>
                    <p className="text-[10px] text-gray-500 dark:text-gray-400 leading-none">{shortAddress}</p>
                  </div>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64">
                <DropdownMenuLabel>
                  <div className="flex flex-col space-y-1">
                    <p className="text-sm font-semibold">{name || "User"}</p>
                    <p className="text-xs text-gray-500 truncate">{email || "No email"}</p>
                    {address && (
                      <div className="flex items-center gap-1 mt-1">
                        <p className="text-[10px] text-gray-400 font-mono truncate flex-1">{address}</p>
                        <CopyButton value={address} label="Wallet address copied" className="h-6 w-6" />
                      </div>
                    )}
                  </div>
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem>
                  <User className="mr-2 h-4 w-4" /> Profile
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setTimezoneSettingsOpen(true)}>
                  <Clock className="mr-2 h-4 w-4" /> Timezone: {timezone}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setThemeSettingsOpen(true)}>
                  <Settings className="mr-2 h-4 w-4" /> Theme Settings
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={handleLogout} className="text-red-600">
                  <LogOut className="mr-2 h-4 w-4" /> Logout
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {breadcrumbs.length > 0 && (
          <div className="border-t border-gray-100 dark:border-gray-800 bg-gray-50/50 dark:bg-gray-900/50 px-4 sm:px-6 py-2 overflow-x-auto no-scrollbar">
            <Breadcrumb>
              <BreadcrumbList className="flex-nowrap whitespace-nowrap">
                {breadcrumbs.map((item, index) => (
                  <div key={index} className="flex items-center gap-1.5 flex-shrink-0">
                    <BreadcrumbItem>
                      <BreadcrumbLink href={item.href} className="text-xs">{item.label}</BreadcrumbLink>
                    </BreadcrumbItem>
                    {index < breadcrumbs.length - 1 && <BreadcrumbSeparator className="text-[10px]" />}
                  </div>
                ))}
              </BreadcrumbList>
            </Breadcrumb>
          </div>
        )}
      </header>

      <ThemeSettingsModal
        open={themeSettingsOpen}
        onClose={() => setThemeSettingsOpen(false)}
      />
      <TimezoneSettingsModal
        open={timezoneSettingsOpen}
        onClose={() => setTimezoneSettingsOpen(false)}
      />
    </>
  );
}
