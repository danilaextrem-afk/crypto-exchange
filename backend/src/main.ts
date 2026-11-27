import { createApp, prepareDatabase } from './app.ts';
import { ConfigError } from './common/errors.ts';
import { createLogger } from './common/logger.ts';
import { loadConfig } from './config/config.ts';

/** Production entry point: reads the environment, starts the service, shuts down gracefully. */
async function main(): Promise<void> {
  // Files the service creates (database, WAL, SHM) are readable by the service user only.
  process.umask(0o077);
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\nSee .env.example for every setting.\n`);
      process.exit(1);
    }
    throw error;
  }

  const logger = createLogger({ level: config.logLevel });
  await prepareDatabase(config, { logger });
  const app = createApp(config, { logger });

  process.on('unhandledRejection', (reason) => logger.error('Unhandled promise rejection', { error: reason }));
  process.on('uncaughtException', (error) => {
    logger.error('Uncaught exception, exiting', { error });
    // Tell the operator before the process disappears (at most 3 s); the platform restarts the service.
    const exit = () => process.exit(1);
    app.incidents
      .notify({ kind: 'crash', severity: 'critical', message: `Uncaught exception: ${error instanceof Error ? error.name : 'unknown'}. The process exits and should be restarted by the platform.` })
      .then(exit, exit);
    setTimeout(exit, 3_000).unref();
  });

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info('Shutting down', { signal });
    // Room for the final off-site snapshot (REMOTE_BACKUP); platforms allow about 30 s after SIGTERM.
    const force = setTimeout(() => process.exit(1), config.remoteBackup.provider === 'off' ? 10_000 : 25_000);
    force.unref();
    app
      .stop()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await app.start();
}

main().catch((error: unknown) => {
  process.stderr.write(`Failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
