import { Controller, Get, Post, Req, Res } from '@nestjs/common';
import { Public } from '@sirius/auth';
import { IncludedService } from './service';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { Readable } from 'node:stream';

// The operator bearer gate must not grant model access. Each included
// endpoint authenticates against its own scoped policy in IncludedService.
@Public()
@Controller('included/v1')
export class IncludedController {
  constructor(private service: IncludedService) {}
  @Get('status') status(@Req() req: FastifyRequest, @Res() res: FastifyReply) {
    return this.run('status', req, res);
  }
  @Get('capacity') capacity(@Req() req: FastifyRequest, @Res() res: FastifyReply) {
    return this.run('capacity', req, res);
  }
  @Post('responses') responses(@Req() req: FastifyRequest, @Res() res: FastifyReply) {
    return this.run('responses', req, res);
  }
  @Post('messages') messages(@Req() req: FastifyRequest, @Res() res: FastifyReply) {
    return this.run('messages', req, res);
  }
  private async run(
    route: Parameters<IncludedService['handle']>[0],
    req: FastifyRequest,
    res: FastifyReply,
  ) {
    const aborted = new AbortController();
    res.raw.once('close', () => {
      if (!res.raw.writableFinished) aborted.abort();
    });
    const key = req.headers['idempotency-key'];
    const auth = req.headers.authorization;
    const result = await this.service.handle(
      route,
      auth?.startsWith('Bearer ') ? auth.slice(7) : '',
      req.body,
      typeof key === 'string' ? key : undefined,
      aborted.signal,
    );
    res
      .status(result.status)
      .header('cache-control', 'no-store')
      .header('content-type', result.headers.get('content-type') ?? 'application/json');
    if (!result.body) return res.send();
    return res.send(Readable.from(result.body));
  }
}
