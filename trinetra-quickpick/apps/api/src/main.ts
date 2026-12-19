import { loadConfig } from './config.ts';
import { createApp } from './app.ts';
import { log } from './lib/http.ts';
import { seedIfEmpty } from './db/seed.ts';

const cfg = loadConfig();
const app = await createApp(cfg);
if (cfg.env !== 'production' && process.env.SEED !== 'false') {
  const seeded = await seedIfEmpty(app.db);
  if (seeded) log('info', 'seeded_demo_data', { store: `${cfg.publicUrl}/s/virar-momos` });
}
const port = await app.listen();
log('info', 'listening', { url: cfg.publicUrl, port, db: app.db.kind, gateway: app.gateway.name });
console.log(`
  TRINETRA QuickPick is running
  ─────────────────────────────
  Customer store : ${cfg.publicUrl}/s/virar-momos
  Stall QR order : ${cfg.publicUrl}/s/virar-momos?walkin=1
  Seller POS     : ${cfg.publicUrl}/pos
  Kitchen display: ${cfg.publicUrl}/kds
  Admin          : ${cfg.publicUrl}/admin
  From a phone on the same Wi-Fi: ${cfg.phoneUrl}/s/virar-momos
`);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    log('info', 'shutting_down', { sig });
    await app.close();
    process.exit(0);
  });
}
