// Entry point for the API server.
import { loadConfig, validateEnvironment } from './config/env.js';
import { createDataStore } from './db/store.js';
import { createCampaignQueueManager } from './services/queue.js';
import { startSamvaadPeriodicSync } from './services/samvaad.js';
import { createApp } from './app.js';

const config = loadConfig();
const envReport = validateEnvironment(config);

for (const warning of envReport.warnings) {
  console.warn(`[ENV] ${warning}`);
}
if (!envReport.valid) {
  for (const error of envReport.errors) {
    console.error(`[ENV ERROR] ${error}`);
  }
  process.exit(1);
}

const store = await createDataStore(config, { deferInitialConnect: true });
const queueManager = await createCampaignQueueManager(config, store);
const { httpServer } = createApp({ config, store, queueManager });
const samvaadSyncHandle = startSamvaadPeriodicSync({ config, store });

const listenHost = !config.isProd && !process.env.HOST ? '::' : config.host;
httpServer.listen(config.port, listenHost, () => {
  console.log(JSON.stringify({
    level: 'info',
    event: 'server_listening',
    nodeEnv: config.nodeEnv,
    host: listenHost,
    port: config.port,
    corsOrigins: config.clientOrigins || [],
    sarvamConfigured: Boolean(config.sarvamApiKey),
    mongodbConfigured: Boolean(config.mongodbUri)
  }));
  console.log(`M2W API available at http://localhost:${config.port} (and http://127.0.0.1:${config.port})`);
  console.log(`Storage: ${store.getMode().mode} | Queue: ${queueManager.getStatus().mode}`);
  console.log(config.sarvamApiKey ? 'Sarvam key configured' : 'Add SARVAM_API_KEY to server/.env');
});

store.waitUntilReady?.().then((result) => {
  console.log(JSON.stringify({
    level: result?.ok ? 'info' : 'warn',
    event: 'storage_initialized',
    mode: store.getMode().mode,
    mongodbConnected: Boolean(result?.ok),
    error: result?.ok ? '' : (result?.error || '')
  }));
}).catch(() => {});

let shuttingDown = false;
const shutdown = async (signal = 'SIGTERM') => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(JSON.stringify({ level: 'info', event: 'shutdown_started', signal }));
  const forceExitTimer = setTimeout(() => {
    console.error(JSON.stringify({ level: 'error', event: 'shutdown_timeout', signal }));
    process.exit(1);
  }, 10_000);
  forceExitTimer.unref?.();

  try {
    samvaadSyncHandle.stop();
    httpServer.closeIdleConnections?.();
    const forceCloseConnections = setTimeout(() => {
      httpServer.closeAllConnections?.();
    }, 400);
    forceCloseConnections.unref?.();
    await new Promise((resolve) => httpServer.close(resolve));
    clearTimeout(forceCloseConnections);
    await queueManager.close();
    await store.close();
    clearTimeout(forceExitTimer);
    console.log(JSON.stringify({ level: 'info', event: 'shutdown_complete', signal }));
    process.exit(0);
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', event: 'shutdown_error', error: err?.message || String(err) }));
    process.exit(1);
  }
};
process.on('SIGINT', () => { void shutdown('SIGINT'); });
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('unhandledRejection', (reason) => {
  console.error(JSON.stringify({ level: 'error', event: 'unhandled_rejection', message: reason?.message || String(reason) }));
});
