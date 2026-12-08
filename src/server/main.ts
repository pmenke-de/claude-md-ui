import { parseArgs } from 'node:util';
import { createServer } from './server.ts';

/**
 * Server process entry: `node src/server/main.ts --project <dir> [--docs <dir>] [--port <n>]`.
 * Used by `cmu start` (detached) and `cmu serve` (foreground).
 */
export async function runServer(args: { project: string; docs?: string; port?: number }): Promise<void> {
  const log = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);
  // A local tool must not stop for one failed event: log it and keep serving.
  const report = (kind: string) => (error: unknown) => log(`${kind}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  process.on('unhandledRejection', report('unhandled rejection'));
  process.on('uncaughtException', report('uncaught exception'));
  const server = await createServer({
    projectDir: args.project,
    docsDir: args.docs,
    port: args.port,
    writeServerJson: true,
    log,
  });
  process.stdout.write(`claude-md-ui running at ${server.url}\n`);
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log(`${signal}: stopping`);
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    server.close().then(
      () => process.exit(0),
      (error) => {
        log(`stop failed: ${String(error)}`);
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGHUP', () => stop('SIGHUP'));
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { project: { type: 'string' }, docs: { type: 'string' }, port: { type: 'string' } },
  });
  runServer({ project: values.project ?? process.cwd(), docs: values.docs, port: values.port ? Number(values.port) : undefined }).catch((error) => {
    process.stderr.write(`claude-md-ui: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
