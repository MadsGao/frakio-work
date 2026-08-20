import { createCompanyBackup, listCompanyBackups } from './backup.mjs';

export function mountCompanyFoundationRoutes(app, dependencies) {
  const { runtimeStore, readState, home, statePath, attachmentRoot } = dependencies;

  app.get('/api/company/system', async (_req, res) => {
    const state = await readState();
    res.json({
      enabled: state.features?.companyFoundationV1 === true,
      stateVersion: Number(state.version || 0),
      schemaVersion: runtimeStore.schemaVersion,
      migrationBackupPath: runtimeStore.migrationBackupPath || '',
      companyReady: false,
    });
  });

  app.get('/api/company/events', (req, res) => {
    const afterCursor = Math.max(0, Number(req.query?.afterCursor || 0));
    res.json({ events: runtimeStore.companyEventsAfter(afterCursor), cursor: afterCursor });
  });

  app.get('/api/company/events/stream', (req, res) => {
    let cursor = Math.max(0, Number(req.query?.afterCursor || req.headers['last-event-id'] || 0));
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    const push = () => {
      const events = runtimeStore.companyEventsAfter(cursor);
      for (const event of events) {
        cursor = Math.max(cursor, event.cursor);
        res.write(`id: ${event.cursor}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      if (!events.length) res.write(': heartbeat\n\n');
    };
    push();
    const timer = setInterval(push, 2000);
    req.on('close', () => clearInterval(timer));
  });

  app.get('/api/company/backups', async (_req, res) => {
    res.json({ backups: await listCompanyBackups(home) });
  });

  app.post('/api/company/backups', async (_req, res) => {
    try {
      const state = await readState();
      const backup = await createCompanyBackup({ home, statePath, attachmentRoot, runtimeStore, state });
      runtimeStore.transaction((store) => {
        store.appendCompanyEvent({ idempotencyKey: `company-backup:${backup.id}`, type: 'company.backup.created', aggregateType: 'company_backup', aggregateId: backup.id, payload: { path: backup.path, sourceSchemaVersion: backup.sourceSchemaVersion } });
      });
      res.json({ backup });
    } catch (error) {
      res.status(500).json({ error: error.message || '公司备份创建失败。', code: 'COMPANY_BACKUP_FAILED' });
    }
  });
}
