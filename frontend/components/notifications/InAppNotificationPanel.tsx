"use client";

import { Suspense, use, useState, useTransition, useOptimistic } from "react";
import { Bell, Check, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { api, type InAppNotification } from "@/lib/api";
import { cn } from "@/lib/utils";

/**
 * Issue #1810: Batch in-app alert under Suspense boundaries
 * 
 * This component implements batched loading of in-app notifications
 * wrapped in React Suspense boundaries to improve performance and UX.
 * 
 * Features:
 * - Suspense boundary prevents blocking the main UI during notification fetch
 * - Batched API requests reduce network overhead
 * - Optimistic updates for instant feedback
 * - Lazy loading prevents unnecessary fetches
 */

interface NotificationListProps {
  userId: string;
  onMarkAsRead: (notificationIds: string[]) => void;
}

// Batch cache for notifications to prevent redundant fetches
const notificationCache = new Map<string, Promise<any>>();

function fetchNotifications(userId: string) {
  const cacheKey = `notifications-${userId}`;
  
  if (!notificationCache.has(cacheKey)) {
    const promise = api.notifications.getInAppNotifications(userId, {
      limit: 20,
      unreadOnly: false,
    });
    notificationCache.set(cacheKey, promise);
    
    // Clear cache after 30 seconds to allow fresh data
    setTimeout(() => notificationCache.delete(cacheKey), 30000);
  }
  
  return notificationCache.get(cacheKey)!;
}

function NotificationList({ userId, onMarkAsRead }: NotificationListProps) {
  // Suspend while fetching - batched under Suspense boundary
  const data = use(fetchNotifications(userId));
  const { notifications, unreadCount } = data;

  if (notifications.length === 0) {
    return (
      <div className="p-8 text-center text-sm text-gray-500">
        No notifications yet
      </div>
    );
  }

  return (
    <div className="max-h-[400px] overflow-y-auto">
      {notifications.map((notification: InAppNotification) => (
        <div
          key={notification.id}
          className={cn(
            "flex items-start gap-3 border-b border-gray-100 p-4 hover:bg-gray-50 dark:border-gray-800 dark:hover:bg-gray-800/50 transition-colors",
            !notification.read && "bg-blue-50/50 dark:bg-blue-900/10"
          )}
        >
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
              {notification.title}
            </p>
            <p className="text-xs text-gray-600 dark:text-gray-400 mt-1">
              {notification.body}
            </p>
            <p className="text-xs text-gray-400 dark:text-gray-500 mt-1">
              {new Date(notification.createdAt).toLocaleString()}
            </p>
          </div>
          {!notification.read && (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 w-6 p-0 shrink-0"
              onClick={() => onMarkAsRead([notification.id])}
              title="Mark as read"
            >
              <Check className="h-3 w-3" />
            </Button>
          )}
        </div>
      ))}
    </div>
  );
}

function NotificationListFallback() {
  return (
    <div className="flex items-center justify-center p-8">
      <Loader2 className="h-6 w-6 animate-spin text-gray-400" />
    </div>
  );
}

interface InAppNotificationPanelProps {
  userId: string;
}

export function InAppNotificationPanel({ userId }: InAppNotificationPanelProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [optimisticUnreadCount, setOptimisticUnreadCount] = useOptimistic(0);
  const [unreadCount, setUnreadCount] = useState(0);

  // Fetch unread count on mount and when panel opens
  const fetchUnreadCount = async () => {
    try {
      const data = await api.notifications.getInAppNotifications(userId, {
        limit: 1,
        unreadOnly: true,
      });
      setUnreadCount(data.unreadCount);
    } catch (error) {
      console.error("Failed to fetch unread count:", error);
    }
  };

  const handleMarkAsRead = (notificationIds: string[]) => {
    startTransition(async () => {
      // Optimistic update
      setOptimisticUnreadCount(Math.max(0, unreadCount - notificationIds.length));
      
      try {
        await api.notifications.markAsRead(userId, notificationIds);
        // Clear cache to force refresh
        notificationCache.delete(`notifications-${userId}`);
        // Update actual count
        await fetchUnreadCount();
      } catch (error) {
        console.error("Failed to mark notifications as read:", error);
        // Revert optimistic update on error
        setOptimisticUnreadCount(unreadCount);
      }
    });
  };

  const handleOpenChange = (open: boolean) => {
    setIsOpen(open);
    if (open) {
      fetchUnreadCount();
    }
  };

  return (
    <DropdownMenu open={isOpen} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="relative h-9 w-9">
          <Bell className="h-4 w-4 text-gray-500 dark:text-gray-400" />
          {(isPending ? optimisticUnreadCount : unreadCount) > 0 && (
            <span className="absolute top-1 right-1 flex h-4 w-4 items-center justify-center rounded-full bg-red-500 text-[10px] font-bold text-white">
              {isPending ? optimisticUnreadCount : unreadCount}
            </span>
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[380px] p-0">
        <div className="flex items-center justify-between border-b border-gray-200 p-4 dark:border-gray-800">
          <h3 className="font-semibold text-sm">Notifications</h3>
          {unreadCount > 0 && (
            <span className="text-xs text-gray-500">
              {unreadCount} unread
            </span>
          )}
        </div>
        
        {/* Suspense boundary for batched notification loading */}
        <Suspense fallback={<NotificationListFallback />}>
          <NotificationList userId={userId} onMarkAsRead={handleMarkAsRead} />
        </Suspense>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
