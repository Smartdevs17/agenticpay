import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { notificationsRouter } from '../notifications.js';

/**
 * Tests for Issue #1810: Batch in-app alert under Suspense boundaries
 * 
 * These tests verify:
 * - Fetching in-app notifications with pagination
 * - Filtering unread notifications
 * - Marking notifications as read
 * - Batch operations
 */

const app = express();
app.use(express.json());
app.use('/notifications', notificationsRouter);

// Mock the DeliveryTracker
vi.mock('../../services/notifications/deliveryTracker.js', () => {
  const mockDeliveries = [
    {
      id: 'notif-1',
      userId: 'user-123',
      channel: 'in-app',
      title: 'Payment received',
      body: 'You received $100',
      read: false,
      createdAt: new Date('2024-01-01').toISOString(),
    },
    {
      id: 'notif-2',
      userId: 'user-123',
      channel: 'in-app',
      title: 'Invoice created',
      body: 'Invoice #123 has been created',
      read: true,
      readAt: new Date('2024-01-02').toISOString(),
      createdAt: new Date('2024-01-01').toISOString(),
    },
    {
      id: 'notif-3',
      userId: 'user-123',
      channel: 'email',
      title: 'Email notification',
      body: 'This is an email',
      read: false,
      createdAt: new Date('2024-01-01').toISOString(),
    },
    {
      id: 'notif-4',
      userId: 'user-456',
      channel: 'in-app',
      title: 'Other user notification',
      body: 'Different user',
      read: false,
      createdAt: new Date('2024-01-01').toISOString(),
    },
  ];

  return {
    DeliveryTracker: vi.fn().mockImplementation(() => ({
      getDeliveriesForUser: vi.fn((userId: string, limit: number) => {
        return Promise.resolve(
          mockDeliveries.filter((d) => d.userId === userId).slice(0, limit)
        );
      }),
      getDelivery: vi.fn((id: string) => {
        return Promise.resolve(mockDeliveries.find((d) => d.id === id));
      }),
    })),
  };
});

describe('In-App Notifications API (Issue #1810)', () => {
  describe('GET /notifications/in-app/:userId', () => {
    it('should fetch in-app notifications for a user', async () => {
      const response = await request(app)
        .get('/notifications/in-app/user-123')
        .expect(200);

      expect(response.body).toHaveProperty('notifications');
      expect(response.body).toHaveProperty('unreadCount');
      expect(response.body).toHaveProperty('hasMore');
      
      // Should only return in-app notifications (not email)
      const notifications = response.body.notifications;
      expect(notifications.length).toBe(2);
      expect(notifications.every((n: any) => n.channel === 'in-app')).toBe(true);
    });

    it('should filter unread notifications when unreadOnly=true', async () => {
      const response = await request(app)
        .get('/notifications/in-app/user-123?unreadOnly=true')
        .expect(200);

      const notifications = response.body.notifications;
      expect(notifications.every((n: any) => !n.read)).toBe(true);
    });

    it('should respect limit parameter', async () => {
      const response = await request(app)
        .get('/notifications/in-app/user-123?limit=1')
        .expect(200);

      expect(response.body.notifications.length).toBeLessThanOrEqual(1);
    });

    it('should return correct unread count', async () => {
      const response = await request(app)
        .get('/notifications/in-app/user-123')
        .expect(200);

      // user-123 has 1 unread in-app notification
      expect(response.body.unreadCount).toBe(1);
    });

    it('should return empty array for user with no notifications', async () => {
      const response = await request(app)
        .get('/notifications/in-app/user-999')
        .expect(200);

      expect(response.body.notifications).toEqual([]);
      expect(response.body.unreadCount).toBe(0);
    });
  });

  describe('POST /notifications/in-app/:userId/read', () => {
    it('should mark notifications as read', async () => {
      const response = await request(app)
        .post('/notifications/in-app/user-123/read')
        .send({ notificationIds: ['notif-1'] })
        .expect(200);

      expect(response.body).toHaveProperty('success', true);
      expect(response.body).toHaveProperty('markedCount');
    });

    it('should require notificationIds array', async () => {
      await request(app)
        .post('/notifications/in-app/user-123/read')
        .send({})
        .expect(400);

      await request(app)
        .post('/notifications/in-app/user-123/read')
        .send({ notificationIds: 'not-an-array' })
        .expect(400);
    });

    it('should handle empty notificationIds array', async () => {
      await request(app)
        .post('/notifications/in-app/user-123/read')
        .send({ notificationIds: [] })
        .expect(400);
    });

    it('should only mark notifications belonging to the user', async () => {
      const response = await request(app)
        .post('/notifications/in-app/user-123/read')
        .send({ notificationIds: ['notif-1', 'notif-4'] }) // notif-4 belongs to user-456
        .expect(200);

      // Should only mark notif-1 (user-123's notification)
      expect(response.body.markedCount).toBe(1);
    });
  });

  describe('Performance and batching', () => {
    it('should handle batched read operations efficiently', async () => {
      const start = Date.now();
      
      await request(app)
        .post('/notifications/in-app/user-123/read')
        .send({ notificationIds: ['notif-1', 'notif-2'] })
        .expect(200);
      
      const duration = Date.now() - start;
      
      // Should complete batched operation quickly (< 500ms)
      expect(duration).toBeLessThan(500);
    });

    it('should support pagination for large notification lists', async () => {
      const page1 = await request(app)
        .get('/notifications/in-app/user-123?limit=1&offset=0')
        .expect(200);

      const page2 = await request(app)
        .get('/notifications/in-app/user-123?limit=1&offset=1')
        .expect(200);

      expect(page1.body.notifications[0]?.id).not.toBe(page2.body.notifications[0]?.id);
    });
  });
});
