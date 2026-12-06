import { describe, it, expect, vi } from 'vitest';
import { xdr } from '@stellar/stellar-sdk';
import { FailedEventManager } from '../../src/ingest/failedEventManager.js';
import { replayFailedEvents } from '../../src/ingest/replay.js';
import { pruneFailedEvents } from '../../src/ingest/prune.js';

describe('Dead-Letter Failed Event Manager (src/ingest/failedEventManager)', () => {
  it('should quarantine failed events with error stack and status PENDING', async () => {
    const mockPrisma = {
      contract: {
        upsert: vi.fn().mockResolvedValue({ id: 'C123' }),
      },
      failedEvent: {
        create: vi.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'fail-1', ...data })),
      },
    } as any;

    const manager = new FailedEventManager(mockPrisma);
    const testError = new Error('Simulation of catastrophic XDR decode failure');

    const result = await manager.recordFailedEvent({
      contractId: 'C123',
      eventId: '100-1-0',
      eventType: 'contract',
      rawPayload: { xdr: 'corrupted-base64' },
      error: testError,
    });

    expect(result.id).toBe('fail-1');
    expect(result.status).toBe('PENDING');
    expect(result.errorLog).toContain('Simulation of catastrophic XDR decode failure');
    expect(mockPrisma.contract.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'C123' } }));
    expect(mockPrisma.failedEvent.create).toHaveBeenCalled();
  });

  it('should mark failed event as resolved upon successful replay', async () => {
    const mockPrisma = {
      failedEvent: {
        update: vi.fn().mockResolvedValue({ id: 'fail-1', status: 'RESOLVED' }),
      },
    } as any;

    const manager = new FailedEventManager(mockPrisma);
    const resolved = await manager.markResolved('fail-1');

    expect(resolved.status).toBe('RESOLVED');
    expect(mockPrisma.failedEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'fail-1' },
        data: expect.objectContaining({ status: 'RESOLVED' }),
      })
    );
  });

  it('should increment retry count when replay fails', async () => {
    const mockPrisma = {
      failedEvent: {
        update: vi.fn().mockResolvedValue({ id: 'fail-1', retryCount: 1 }),
      },
    } as any;

    const manager = new FailedEventManager(mockPrisma);
    const updated = await manager.recordReplayFailure('fail-1', 'Still broken');

    expect(updated.retryCount).toBe(1);
    expect(mockPrisma.failedEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'fail-1' },
        data: expect.objectContaining({
          retryCount: { increment: 1 },
          errorLog: 'Still broken',
        }),
      })
    );
  });

  describe('replayFailedEvents summary return', () => {
    it('should return zeroed summary when no pending failed events exist', async () => {
      const mockFailedManager = {
        getPendingFailedEvents: vi.fn().mockResolvedValue([]),
      } as any;
      const mockCursorManager = {} as any;

      const summary = await replayFailedEvents({
        batchSize: 10,
        failedManager: mockFailedManager,
        cursorManager: mockCursorManager,
      });

      expect(mockFailedManager.getPendingFailedEvents).toHaveBeenCalledWith(10);
      expect(summary).toEqual({ total: 0, succeeded: 0, failed: 0 });
    });

    it('should return exact total, succeeded, and failed counts after replaying events', async () => {
      const validPayload = {
        id: '500-1-0',
        contractId: 'C123',
        type: 'contract',
        ledger: 500,
        ledgerClosedAt: '2026-10-23T12:00:00Z',
        txHash: '0xabc',
        topic: [xdr.ScVal.scvSymbol('ping').toXDR('base64')],
        value: xdr.ScVal.scvSymbol('pong').toXDR('base64'),
      };

      const mockFailedManager = {
        getPendingFailedEvents: vi.fn().mockResolvedValue([
          { id: 'fail-ok', contractId: 'C123', eventId: '500-1-0', rawPayload: validPayload },
          { id: 'fail-err', contractId: 'C123', eventId: '500-2-0', rawPayload: validPayload },
        ]),
        markResolved: vi.fn().mockResolvedValue({}),
        recordReplayFailure: vi.fn().mockResolvedValue({}),
      } as any;

      const mockCursorManager = {
        saveEventsAndCursor: vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(new Error('DB write timeout')),
      } as any;

      const summary = await replayFailedEvents({
        batchSize: 25,
        failedManager: mockFailedManager,
        cursorManager: mockCursorManager,
      });

      expect(summary).toEqual({ total: 2, succeeded: 1, failed: 1 });
      expect(mockFailedManager.markResolved).toHaveBeenCalledWith('fail-ok');
      expect(mockFailedManager.recordReplayFailure).toHaveBeenCalledWith(
        'fail-err',
        expect.any(Error)
      );
    });
  });

  describe('pruneFailedEvents minimum retention day guard', () => {
    it('should clamp --days=0 and negative values to at least 1 day', async () => {
      const mockFailedManager = {
        prune: vi.fn().mockResolvedValue(4),
      } as any;

      const countZero = await pruneFailedEvents({
        argv: ['--days=0'],
        failedManager: mockFailedManager,
      });
      expect(countZero).toBe(4);
      expect(mockFailedManager.prune).toHaveBeenLastCalledWith(1);

      await pruneFailedEvents({
        days: -7,
        argv: [],
        failedManager: mockFailedManager,
      });
      expect(mockFailedManager.prune).toHaveBeenLastCalledWith(1);
    });

    it('should honor valid --days values above 1 and default to 14 days', async () => {
      const mockFailedManager = {
        prune: vi.fn().mockResolvedValue(2),
      } as any;

      await pruneFailedEvents({
        argv: [],
        failedManager: mockFailedManager,
      });
      expect(mockFailedManager.prune).toHaveBeenLastCalledWith(14);

      await pruneFailedEvents({
        argv: ['--days=30'],
        failedManager: mockFailedManager,
      });
      expect(mockFailedManager.prune).toHaveBeenLastCalledWith(30);
    });
  });
});
