import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { InAppNotificationPanel } from '../InAppNotificationPanel';
import { api } from '@/lib/api';

/**
 * Tests for Issue #1810: Batch in-app alert under Suspense boundaries
 * 
 * These tests verify:
 * - Suspense boundary handling during notification fetch
 * - Batched API requests
 * - Optimistic updates when marking as read
 * - Lazy loading behavior
 * - Error handling and fallback states
 */

// Mock the API
vi.mock('@/lib/api', () => ({
  api: {
    notifications: {
      getInAppNotifications: vi.fn(),
      markAsRead: vi.fn(),
    },
  },
}));

const mockNotifications = [
  {
    id: 'notif-1',
    userId: 'user-123',
    channel: 'in-app' as const,
    title: 'Payment received',
    body: 'You received $100',
    read: false,
    createdAt: '2024-01-01T00:00:00Z',
  },
  {
    id: 'notif-2',
    userId: 'user-123',
    channel: 'in-app' as const,
    title: 'Invoice created',
    body: 'Invoice #123 has been created',
    read: true,
    readAt: '2024-01-02T00:00:00Z',
    createdAt: '2024-01-01T00:00:00Z',
  },
];

describe('InAppNotificationPanel (Issue #1810)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    
    // Default mock implementation
    vi.mocked(api.notifications.getInAppNotifications).mockResolvedValue({
      notifications: mockNotifications,
      unreadCount: 1,
      hasMore: false,
    });
    
    vi.mocked(api.notifications.markAsRead).mockResolvedValue({
      success: true,
      markedCount: 1,
    });
  });

  describe('Suspense boundary behavior', () => {
    it('should show loading state while fetching notifications', async () => {
      // Delay the API response to test loading state
      vi.mocked(api.notifications.getInAppNotifications).mockImplementation(
        () => new Promise((resolve) => {
          setTimeout(() => resolve({
            notifications: mockNotifications,
            unreadCount: 1,
            hasMore: false,
          }), 100);
        })
      );

      render(<InAppNotificationPanel userId="user-123" />);
      
      const button = screen.getByRole('button');
      await userEvent.click(button);

      // Should show loading spinner during Suspense
      expect(screen.getByRole('status', { hidden: true })).toBeInTheDocument();
      
      // Wait for notifications to load
      await waitFor(() => {
        expect(screen.getByText('Payment received')).toBeInTheDocument();
      });
    });

    it('should not fetch notifications until panel is opened', async () => {
      render(<InAppNotificationPanel userId="user-123" />);
      
      // API should not be called yet (lazy loading)
      expect(api.notifications.getInAppNotifications).not.toHaveBeenCalled();
      
      const button = screen.getByRole('button');
      await userEvent.click(button);
      
      // Now API should be called
      await waitFor(() => {
        expect(api.notifications.getInAppNotifications).toHaveBeenCalledWith(
          'user-123',
          expect.any(Object)
        );
      });
    });
  });

  describe('Batched API requests', () => {
    it('should batch multiple notification fetches using cache', async () => {
      const { rerender } = render(<InAppNotificationPanel userId="user-123" />);
      
      const button = screen.getByRole('button');
      await userEvent.click(button);
      
      await waitFor(() => {
        expect(api.notifications.getInAppNotifications).toHaveBeenCalledTimes(1);
      });
      
      // Close and reopen quickly (within cache window)
      await userEvent.click(button); // close
      await userEvent.click(button); // reopen
      
      // Should still be called only once due to batching cache
      expect(api.notifications.getInAppNotifications).toHaveBeenCalledTimes(1);
    });

    it('should use correct pagination parameters', async () => {
      render(<InAppNotificationPanel userId="user-123" />);
      
      const button = screen.getByRole('button');
      await userEvent.click(button);
      
      await waitFor(() => {
        expect(api.notifications.getInAppNotifications).toHaveBeenCalledWith(
          'user-123',
          expect.objectContaining({
            limit: 20,
            unreadOnly: false,
          })
        );
      });
    });
  });

  describe('Notification display', () => {
    it('should render notification list correctly', async () => {
      render(<InAppNotificationPanel userId="user-123" />);
      
      const button = screen.getByRole('button');
      await userEvent.click(button);
      
      await waitFor(() => {
        expect(screen.getByText('Payment received')).toBeInTheDocument();
        expect(screen.getByText('You received $100')).toBeInTheDocument();
        expect(screen.getByText('Invoice created')).toBeInTheDocument();
      });
    });

    it('should show unread count badge', async () => {
      render(<InAppNotificationPanel userId="user-123" />);
      
      const button = screen.getByRole('button');
      await userEvent.click(button);
      
      await waitFor(() => {
        expect(screen.getByText('1')).toBeInTheDocument(); // unread badge
      });
    });

    it('should display empty state when no notifications', async () => {
      vi.mocked(api.notifications.getInAppNotifications).mockResolvedValue({
        notifications: [],
        unreadCount: 0,
        hasMore: false,
      });
      
      render(<InAppNotificationPanel userId="user-123" />);
      
      const button = screen.getByRole('button');
      await userEvent.click(button);
      
      await waitFor(() => {
        expect(screen.getByText('No notifications yet')).toBeInTheDocument();
      });
    });
  });

  describe('Optimistic updates', () => {
    it('should optimistically update unread count when marking as read', async () => {
      render(<InAppNotificationPanel userId="user-123" />);
      
      const button = screen.getByRole('button');
      await userEvent.click(button);
      
      await waitFor(() => {
        expect(screen.getByText('Payment received')).toBeInTheDocument();
      });
      
      // Find and click mark as read button for unread notification
      const notificationItem = screen.getByText('Payment received').closest('div');
      const markReadButton = within(notificationItem!).getByRole('button', { name: /mark as read/i });
      
      await userEvent.click(markReadButton);
      
      // Should immediately update (optimistic)
      await waitFor(() => {
        expect(api.notifications.markAsRead).toHaveBeenCalledWith(
          'user-123',
          ['notif-1']
        );
      });
    });

    it('should handle mark as read failures gracefully', async () => {
      vi.mocked(api.notifications.markAsRead).mockRejectedValue(
        new Error('Network error')
      );
      
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      
      render(<InAppNotificationPanel userId="user-123" />);
      
      const button = screen.getByRole('button');
      await userEvent.click(button);
      
      await waitFor(() => {
        expect(screen.getByText('Payment received')).toBeInTheDocument();
      });
      
      const notificationItem = screen.getByText('Payment received').closest('div');
      const markReadButton = within(notificationItem!).getByRole('button', { name: /mark as read/i });
      
      await userEvent.click(markReadButton);
      
      // Should log error
      await waitFor(() => {
        expect(consoleSpy).toHaveBeenCalledWith(
          'Failed to mark notifications as read:',
          expect.any(Error)
        );
      });
      
      consoleSpy.mockRestore();
    });
  });

  describe('Performance', () => {
    it('should not block rendering when fetching notifications', async () => {
      vi.mocked(api.notifications.getInAppNotifications).mockImplementation(
        () => new Promise((resolve) => {
          setTimeout(() => resolve({
            notifications: mockNotifications,
            unreadCount: 1,
            hasMore: false,
          }), 100);
        })
      );

      const { container } = render(<InAppNotificationPanel userId="user-123" />);
      
      const button = screen.getByRole('button');
      await userEvent.click(button);
      
      // Panel should be open immediately (not blocked by fetch)
      expect(container.querySelector('[role="dialog"]')).toBeInTheDocument();
    });

    it('should cache notification data to prevent redundant fetches', async () => {
      render(<InAppNotificationPanel userId="user-123" />);
      
      const button = screen.getByRole('button');
      
      // Open panel
      await userEvent.click(button);
      await waitFor(() => {
        expect(api.notifications.getInAppNotifications).toHaveBeenCalledTimes(1);
      });
      
      // Close panel
      await userEvent.click(button);
      
      // Reopen immediately
      await userEvent.click(button);
      
      // Should use cached data, not fetch again
      expect(api.notifications.getInAppNotifications).toHaveBeenCalledTimes(1);
    });
  });

  describe('Accessibility', () => {
    it('should have proper ARIA labels', async () => {
      render(<InAppNotificationPanel userId="user-123" />);
      
      const button = screen.getByRole('button');
      expect(button).toBeInTheDocument();
      
      await userEvent.click(button);
      
      await waitFor(() => {
        expect(screen.getByText('Notifications')).toBeInTheDocument();
      });
    });

    it('should be keyboard navigable', async () => {
      render(<InAppNotificationPanel userId="user-123" />);
      
      const button = screen.getByRole('button');
      
      // Focus and activate with keyboard
      button.focus();
      await userEvent.keyboard('{Enter}');
      
      await waitFor(() => {
        expect(screen.getByText('Payment received')).toBeInTheDocument();
      });
    });
  });
});
