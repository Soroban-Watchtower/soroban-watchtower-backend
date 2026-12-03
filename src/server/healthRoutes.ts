import { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { PrismaClient } from '@prisma/client';
import { Redis } from 'ioredis';
import { prisma as defaultPrisma } from '../db/client.js';
import { createCursorManager } from '../ingest/cursorManager.js';
import { parseRedisConnection } from '../queue/alertQueue.js';
import { config } from '../config/env.js';

export interface RedisPingable {
  ping(): Promise<string>;
}

export interface HealthRoutesOptions {
  redisClient?: RedisPingable;
  prismaClient?: PrismaClient;
}

const SERVICE_NAME = 'soroban-watchtower-backend';

export const healthRoutes: FastifyPluginAsync<HealthRoutesOptions> = async (
  fastify: FastifyInstance,
  options: HealthRoutesOptions = {}
) => {
  const prisma = options.prismaClient || defaultPrisma;
  const cursorManager = createCursorManager(prisma);
  let internalRedis: Redis | null = null;

  const getRedisClient = (): RedisPingable => {
    if (options.redisClient) {
      return options.redisClient;
    }

    if (!internalRedis || internalRedis.status === 'end') {
      internalRedis = new Redis({
        ...parseRedisConnection(config.REDIS_URL),
        lazyConnect: true,
        connectTimeout: 2000,
        maxRetriesPerRequest: 0,
        retryStrategy: () => null,
      });
      // Prevent unhandled EventEmitter 'error' crashes when Redis is offline; ping() catches failures
      internalRedis.on('error', () => {});
    }

    return internalRedis;
  };

  fastify.addHook('onClose', async () => {
    if (internalRedis) {
      internalRedis.disconnect();
      internalRedis = null;
    }
  });

  /**
   * Basic process health check.
   */
  fastify.get('/healthz', async (_request, reply) => {
    return reply.status(200).send({
      status: 'ok',
      service: SERVICE_NAME,
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
    });
  });

  /**
   * Kubernetes Liveness Probe: Verifies process is responsive and not deadlocked.
   */
  fastify.get('/livez', async (_request, reply) => {
    const memory = process.memoryUsage();
    return reply.status(200).send({
      status: 'alive',
      service: SERVICE_NAME,
      uptimeSeconds: Math.floor(process.uptime()),
      memory: {
        heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
        heapTotalMb: Math.round(memory.heapTotal / 1024 / 1024),
        rssMb: Math.round(memory.rss / 1024 / 1024),
      },
      timestamp: new Date().toISOString(),
    });
  });

  /**
   * Kubernetes Readiness Probe: Verifies database, Redis, and poller connectivity.
   */
  fastify.get('/readyz', async (_request, reply) => {
    const checks: Record<string, { status: 'healthy' | 'unhealthy'; error?: string; latencyMs?: number }> = {};
    let isReady = true;

    // 1. PostgreSQL Database Connectivity Check
    const dbStart = performance.now();
    try {
      await prisma.$queryRaw`SELECT 1`;
      checks.database = {
        status: 'healthy',
        latencyMs: Math.round(performance.now() - dbStart),
      };
    } catch (err: any) {
      isReady = false;
      checks.database = {
        status: 'unhealthy',
        error: err.message,
      };
    }

    // 2. Redis Connectivity Check (Alert Queue & Cooldown Manager)
    const redisStart = performance.now();
    try {
      const pong = await getRedisClient().ping();
      if (pong !== 'PONG') {
        throw new Error(`Unexpected Redis PING response: ${pong}`);
      }
      checks.redis = {
        status: 'healthy',
        latencyMs: Math.round(performance.now() - redisStart),
      };
    } catch (redisErr: any) {
      isReady = false;
      checks.redis = {
        status: 'unhealthy',
        error: redisErr.message,
      };
    }

    // 3. Ingestion Lag Status Check
    try {
      const activeContracts = await prisma.contract.findMany({
        where: { active: true },
        select: { id: true },
        take: 5,
      });

      let maxLag = 0n;
      for (const c of activeContracts) {
        const lagInfo = await cursorManager.getLag(c.id);
        if (lagInfo && lagInfo.lag > maxLag) {
          maxLag = lagInfo.lag;
        }
      }

      checks.poller = {
        status: 'healthy',
        latencyMs: Number(maxLag),
      };
    } catch (pollerErr: any) {
      checks.poller = {
        status: 'unhealthy',
        error: pollerErr.message,
      };
    }

    const statusCode = isReady ? 200 : 503;
    return reply.status(statusCode).send({
      status: isReady ? 'ready' : 'not_ready',
      checks,
      timestamp: new Date().toISOString(),
    });
  });
};
