import type { MigrationInterface, QueryRunner } from 'typeorm';

// Only reserve the two package identifiers. This migration never enables a package or grants business rights.
export class InternationalTrials1798131600000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`ALTER TABLE r3_trial DROP CONSTRAINT r3_trial_module_check,
      ADD CONSTRAINT r3_trial_module_check CHECK(module IN ('31','32','33','34','36'))`);
  }

  async down(db: QueryRunner) {
    if (!db.isTransactionActive) throw new Error('分包回退需要事务');
    await db.query('LOCK TABLE r0_records,r1_documents,r3_trial IN ACCESS EXCLUSIVE MODE');
    const [guard] = await db.query(`SELECT EXISTS(SELECT FROM r3_trial WHERE module IN ('33','34'))
      OR EXISTS(SELECT FROM r1_documents WHERE data->'trade'->>'module' IN ('33','34'))
      OR EXISTS(SELECT FROM r0_records WHERE kind IN ('fxUnit','fxWallet','bookSource','reportPair')) AS used`);
    if (guard.used) throw new Error('已登记分包或存在跨币种、核对历史，须前向修复');
    await db.query(`ALTER TABLE r3_trial DROP CONSTRAINT r3_trial_module_check,
      ADD CONSTRAINT r3_trial_module_check CHECK(module IN ('31','32','36'))`);
  }
}
