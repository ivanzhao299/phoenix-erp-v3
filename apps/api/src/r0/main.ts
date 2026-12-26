import { monitorTick } from './monitor';
import { scheduled } from './daily';
import 'reflect-metadata';
import { Body as JsonBody, Controller, Get, HttpCode, Module, Post, Req, Res } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { json, Request, Response, static as serve } from 'express';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { ensure, env, locked, Refusal, event, hash } from './core';
import { authenticate, Body, enroll, login } from './identity';
import { activateDue, load } from './workflow';
import { command } from './service';

import { connection, verifyGovernance } from './storage';
const ds = connection(process.env);
const origin = new URL(env('ORIGIN'));
const secure = origin.protocol === 'https:';
ensure(
  secure ||
    (origin.protocol === 'http:' && origin.hostname === '127.0.0.1' && process.env.R0_BIND !== 'container'),
  '非本机地址必须使用 HTTPS',
);
const cookie = secure ? '__Host-r0' : 'r0';
const opts = { httpOnly: true, sameSite: 'strict' as const, secure, path: '/' };
@Controller('api/r0')
class Gateway {
  @Get('ready')
  async ready() {
    await verifyGovernance(ds.manager, process.env);
    return { ready: true };
  }
  @Post('command')
  @HttpCode(200)
  async process(@Req() req: Request, @Res() res: Response, @JsonBody() b: Body) {
    const trace = randomUUID();
    let actor = 'guest';
    res.set('Cache-Control', 'no-store').set('X-Request-Id', trace);
    try {
      ensure(
        req.headers.origin === origin.origin &&
          req.is('application/json') &&
          req.headers['x-r0-client'] === '1',
        '请求来源不符合要求',
        403,
      );
      ensure(b && typeof b === 'object' && typeof b.action === 'string', '无效请求', 400);
      const result = await locked(ds, async (db) => {
        await activateDue(db);
        if (b.action === 'begin' || b.action === 'enroll') return enroll(db, b, trace);
        const raw = req.headers.cookie
          ?.split(/;\s*/)
          .find((s) => s.startsWith(cookie + '='))
          ?.slice(cookie.length + 1);
        if (b.action === 'login') {
          const signed = await login(db, b, req.headers['user-agent'] || 'browser', trace);
          // Rotate only this browser's previous session after a successful sign-in.
          if (signed.session && raw) {
            const [[prior]] = await db.query(
              'UPDATE r0_sessions SET revoked=now() WHERE token_hash=$1 AND revoked IS NULL RETURNING id,uid',
              [hash(raw)],
            );
            if (prior) await event(db, prior.uid, 'session.replaced', prior.id, trace);
          }
          return signed;
        }
        ensure(raw, '请先登录', 401);
        const user = await authenticate(db, raw);
        actor = user.id;
        // The shared HttpOnly cookie may now belong to another tab. Bind every
        // non-bootstrap request to the session that rendered the form.
        const expected = req.headers['x-r0-session'];
        ensure(
          (b.action === 'view' && expected === undefined) || expected === user.sid,
          '会话已改变，请重新载入工作台',
          401,
        );
        return command(db, await load(db), user, b, trace);
      });
      if (result?.denied) return res.status(401).json({ error: '验证失败、凭据过期或账号已锁定', trace });
      if (result?.session) {
        res.cookie(cookie, result.session, opts);
        return res.json({ ok: true, sid: result.sid, trace });
      }
      if (['logout', 'password', 'factorFinish'].includes(b.action as string)) res.clearCookie(cookie, opts);
      return res.json({ ...result, trace });
    } catch (e) {
      const duplicate = (e as { code?: string }).code === '23505';
      const status = e instanceof Refusal ? e.status : duplicate ? 409 : 503;
      const error =
        e instanceof Refusal
          ? e.message
          : duplicate
            ? '唯一标识已占用，请刷新核对'
            : '服务暂不可用，请凭请求号查询';
      if (status === 503) console.error('R0_UNAVAILABLE', trace, (e as { code?: string }).code || 'internal');
      try {
        await event(ds.manager, actor, 'refused', '-', trace, 'DENIED', { status });
      } catch {
        return res.status(503).json({ error: '审计服务不可用', trace });
      }
      return res.status(status).json({ error, trace });
    }
  }
}
@Module({ controllers: [Gateway] })
class R0Module {}
async function main() {
  await ds.initialize();
  await verifyGovernance(ds.manager, process.env);
  const app = await NestFactory.create(R0Module, { bodyParser: false, logger: ['error', 'warn'] });
  app.use(json({ limit: '3mb', strict: true }));
  app.use((_req: Request, res: Response, next: () => void) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
    next();
  });
  app.use(
    serve(resolve(__dirname, '../../../web/build/r0/out'), {
      dotfiles: 'deny',
      redirect: false,
      index: 'index.html',
    }),
  );
  app.enableShutdownHooks();
  await app.listen(
    Number(process.env.R0_HTTP_PORT || origin.port || 3100),
    process.env.R0_BIND === 'container' ? '0.0.0.0' : '127.0.0.1',
  );
  if (origin.port === '0') {
    ensure(origin.hostname === '127.0.0.1' && process.env.R0_BIND !== 'container', '仅本机测试支持动态端口');
    const address = app.getHttpServer().address();
    ensure(address && typeof address === 'object', '未绑定本机端口');
    origin.port = String(address.port);
    console.log('R0_BOUND=' + origin.origin);
  }
  let running = false;
  const tick = async (trigger: 'STARTUP' | 'INTERVAL') => {
    if (running) return;
    running = true;
    try {
      await locked(ds, async (db) => {
        await activateDue(db);
        const c = await load(db);
        if (c.operations) await scheduled(db, c, undefined, trigger);
        if (c.trading) await monitorTick(db, c);
      });
    } catch {
      console.error('R0_SCHEDULE_FAILED');
    } finally {
      running = false;
    }
  };
  setInterval(() => void tick('INTERVAL'), 30000).unref();
  void tick('STARTUP');
  console.log('R0_READY');
}
main().catch(() => {
  console.error('R0_BOOT=HOLD');
  process.exit(1);
});
