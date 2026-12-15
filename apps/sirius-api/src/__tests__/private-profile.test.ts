import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

test('private profile has no discovery traffic, legacy listeners or ambient dotenv', async () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-private-');
  try {
    const src = `
 import {NestFactory} from '@nestjs/core';
 import {FastifyAdapter} from '@nestjs/platform-fastify';
 let probes=0;
 globalThis.fetch=async()=>{probes++;return new Response('{}')};
 const {AppModule}=await import('./apps/sirius-api/src/app.module.ts');
 const app=await NestFactory.create(AppModule,new FastifyAdapter(),{logger:false});
 await app.init();
 const server=app.getHttpAdapter().getInstance();
 const health=await server.inject({url:'/health',method:'GET'});
 const statuses=[];
 for(const [method,url] of [['GET','/v1/models'],['POST','/providers/reload'],['GET','/included/v1/capacity']]){
 const response=await server.inject({method,url});
 statuses.push(response.statusCode);
 }
 console.log(JSON.stringify({profile:health.json().profile,commit:health.json().build?.commit,probes,statuses}));
 await app.close();`;
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-install',
        '--no-env-file',
        '--define',
        'SIRIUS_BUILD_COMMIT=' + JSON.stringify('fixture-commit'),
        '-e',
        src,
      ],
      {
        cwd: resolve(import.meta.dir, '../../../..'),
        env: {
          HOME: dir,
          NODE_ENV: 'production',
          PATH: process.env.PATH,
          SIRIUS_PROFILE: 'included-loopback',
          SIRIUS_LOG_LEVEL: 'silent',
        },
        stdout: 'pipe',
        stderr: 'inherit',
      },
    );
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(JSON.parse(output.trim())).toEqual({
      profile: 'included-loopback',
      commit: 'fixture-commit',
      probes: 0,
      statuses: [404, 404, 503],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 12000);
