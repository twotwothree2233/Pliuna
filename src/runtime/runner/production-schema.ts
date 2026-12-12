import type Database from 'better-sqlite3'
import identitySql from '../../shared/contracts/005-production-identity.sql?raw'

export function installProductionIdentitySchema(db: Database.Database): void {
  db.transaction(() => {
    db.exec(identitySql)
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='business_upgrade_state'").get()) {
      for (const table of ['runner_artifact_slots', 'runner_production_submissions']) for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS business_v2_${table}_${event.toLowerCase()} AFTER ${event} ON ${table} BEGIN UPDATE business_upgrade_state SET v2_writes=1 WHERE id=1 AND v2_writes=0; END`)
      }
    }
  })()
}
