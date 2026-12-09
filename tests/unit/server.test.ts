import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { buildServer, resolveCorsOrigin } from '../../src/server/server.js';
import { healthRoutes } from '../../src/server/healthRoutes.js';
import { REQUEST_ID_HEADER } from '../../src/observability/requestId.js';

describe('Fastify REST API Server & Health Routes (src/server)', () => {
  let server: FastifyInstance;

  beforeAll(async () => {
    server = await buildServer({ enableLogging: false });
    await server.ready();
  });

  afterAll(async () => {
    await server.close();
  });

  it('should redirect GET / to /docs Swagger UI', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/',
    });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe('/docs');
  });

  it('should respond with 200 OK on /healthz', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/healthz',
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.status).toBe('ok');
    expect(body.service).toBe('soroban-watchtower-backend');
    expect(typeof body.uptime).toBe('number');
  });

  it('should respond with 200 OK on /livez with memory stats', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/livez',
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.status).toBe('alive');
    expect(body.service).toBe('soroban-watchtower-backend');
    expect(body.memory).toBeDefined();
    expect(typeof body.memory.heapUsedMb).toBe('number');
  });

  it('should expose Prometheus metrics on /metrics with proper content-type', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/metrics',
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/plain');
    expect(response.body).toContain('# HELP');
    expect(response.body).toContain('# TYPE');
  });

  it('should inject and propagate correlation request ID header', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/healthz',
    });

    const header = response.headers[REQUEST_ID_HEADER];
    expect(header).toBeDefined();
    expect(typeof header).toBe('string');
    expect(header).toMatch(/^req_/);
  });

  it('should preserve incoming x-request-id if supplied by client', async () => {
    const customId = 'client-provided-correlation-id-999';
    const response = await server.inject({
      method: 'GET',
      url: '/healthz',
      headers: {
        [REQUEST_ID_HEADER]: customId,
      },
    });

    expect(response.headers[REQUEST_ID_HEADER]).toBe(customId);
  });

  it('should format 404 responses according to RFC 7807 Problem Details', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/non-existent-route',
    });

    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toContain('application/problem+json');
    const body = JSON.parse(response.body);
    expect(body.type).toBe('https://soroban-watchtower.io/errors/resource-not-found');
    expect(body.status).toBe(404);
    expect(body.title).toBe('Not Found');
    expect(body.instance).toBe('/non-existent-route');
  });

  describe('/readyz Readiness Probe (PostgreSQL + Redis)', () => {
    it('should return 200 ready when both PostgreSQL and Redis are healthy', async () => {
      const app = Fastify();
      const mockPrisma = {
        $queryRaw: vi.fn().mockResolvedValue([{ 1: 1 }]),
        contract: { findMany: vi.fn().mockResolvedValue([]) },
      } as any;
      const mockRedis = {
        ping: vi.fn().mockResolvedValue('PONG'),
      };

      await app.register(healthRoutes, { prismaClient: mockPrisma, redisClient: mockRedis });

      const response = await app.inject({ method: 'GET', url: '/readyz' });
      expect(response.statusCode).toBe(200);

      const body = JSON.parse(response.body);
      expect(body.status).toBe('ready');
      expect(body.checks.database.status).toBe('healthy');
      expect(body.checks.redis.status).toBe('healthy');
      expect(typeof body.checks.redis.latencyMs).toBe('number');
      expect(mockRedis.ping).toHaveBeenCalledTimes(1);

      await app.close();
    });

    it('should return 503 not_ready when Redis ping fails even if PostgreSQL is healthy', async () => {
      const app = Fastify();
      const mockPrisma = {
        $queryRaw: vi.fn().mockResolvedValue([{ 1: 1 }]),
        contract: { findMany: vi.fn().mockResolvedValue([]) },
      } as any;
      const mockRedis = {
        ping: vi.fn().mockRejectedValue(new Error('ECONNREFUSED 127.0.0.1:6379')),
      };

      await app.register(healthRoutes, { prismaClient: mockPrisma, redisClient: mockRedis });

      const response = await app.inject({ method: 'GET', url: '/readyz' });
      expect(response.statusCode).toBe(503);

      const body = JSON.parse(response.body);
      expect(body.status).toBe('not_ready');
      expect(body.checks.database.status).toBe('healthy');
      expect(body.checks.redis.status).toBe('unhealthy');
      expect(body.checks.redis.error).toContain('ECONNREFUSED');

      await app.close();
    });

    it('should return 503 not_ready when PostgreSQL fails even if Redis is healthy', async () => {
      const app = Fastify();
      const mockPrisma = {
        $queryRaw: vi.fn().mockRejectedValue(new Error('PostgreSQL connection refused')),
        contract: { findMany: vi.fn().mockResolvedValue([]) },
      } as any;
      const mockRedis = {
        ping: vi.fn().mockResolvedValue('PONG'),
      };

      await app.register(healthRoutes, { prismaClient: mockPrisma, redisClient: mockRedis });

      const response = await app.inject({ method: 'GET', url: '/readyz' });
      expect(response.statusCode).toBe(503);

      const body = JSON.parse(response.body);
      expect(body.status).toBe('not_ready');
      expect(body.checks.database.status).toBe('unhealthy');
      expect(body.checks.redis.status).toBe('healthy');

      await app.close();
    });
  });

  describe('Configurable CORS Origin (CORS_ORIGIN)', () => {
    it('should resolve permissive, disabled, single, and comma-separated origins', () => {
      expect(resolveCorsOrigin(undefined)).toBe(true);
      expect(resolveCorsOrigin('')).toBe(true);
      expect(resolveCorsOrigin('*')).toBe(true);
      expect(resolveCorsOrigin('true')).toBe(true);
      expect(resolveCorsOrigin('false')).toBe(false);
      expect(resolveCorsOrigin('https://dashboard.watchtower.io')).toBe(
        'https://dashboard.watchtower.io'
      );
      expect(
        resolveCorsOrigin('https://dashboard.watchtower.io, https://staging.watchtower.io')
      ).toEqual(['https://dashboard.watchtower.io', 'https://staging.watchtower.io']);
    });

    it('should restrict Access-Control-Allow-Origin to the configured trusted domain', async () => {
      const restrictedServer = await buildServer({
        enableLogging: false,
        corsOrigin: 'https://dashboard.watchtower.io',
      });
      await restrictedServer.ready();

      const allowedRes = await restrictedServer.inject({
        method: 'GET',
        url: '/healthz',
        headers: { origin: 'https://dashboard.watchtower.io' },
      });
      expect(allowedRes.statusCode).toBe(200);
      expect(allowedRes.headers['access-control-allow-origin']).toBe(
        'https://dashboard.watchtower.io'
      );

      const blockedRes = await restrictedServer.inject({
        method: 'GET',
        url: '/healthz',
        headers: { origin: 'https://untrusted.attacker.com' },
      });
      // For a single fixed origin, @fastify/cors sends the static trusted origin (never reflects the untrusted origin)
      expect(blockedRes.headers['access-control-allow-origin']).not.toBe(
        'https://untrusted.attacker.com'
      );
      expect(blockedRes.headers['access-control-allow-origin']).toBe(
        'https://dashboard.watchtower.io'
      );

      await restrictedServer.close();
    });

    it('should allow listed origins and omit CORS header for untrusted origins in multi-origin mode', async () => {
      const multiOriginServer = await buildServer({
        enableLogging: false,
        corsOrigin: 'https://dashboard.watchtower.io, https://staging.watchtower.io',
      });
      await multiOriginServer.ready();

      const stagingRes = await multiOriginServer.inject({
        method: 'GET',
        url: '/healthz',
        headers: { origin: 'https://staging.watchtower.io' },
      });
      expect(stagingRes.headers['access-control-allow-origin']).toBe(
        'https://staging.watchtower.io'
      );

      const untrustedRes = await multiOriginServer.inject({
        method: 'GET',
        url: '/healthz',
        headers: { origin: 'https://untrusted.attacker.com' },
      });
      expect(untrustedRes.headers['access-control-allow-origin']).toBeUndefined();

      await multiOriginServer.close();
    });
  });
});
