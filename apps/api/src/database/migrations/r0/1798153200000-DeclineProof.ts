import type { MigrationInterface, QueryRunner } from 'typeorm';

// Optional offline installation in the preview store. Only a separate trusted
// verifier may attest finality. Neither web requests nor timeouts are evidence.
export class DeclineProof1798153200000 implements MigrationInterface {
  async up(db: QueryRunner) {
    if (!db.isTransactionActive) throw new Error('支付终态安装须使用事务');
    const [scope] = await db.query("SELECT current_database()='phoenix_r0_preview' AS ok");
    if (!scope.ok) throw new Error('仅限隔离预览库');
    await db.query(`CREATE UNIQUE INDEX r3_channel_final_key ON public.r3_channel
      (ticket,merchant,reference,direction,currency,amount,outcome,verified_at)`);
    await db.query(`CREATE TABLE public.r3_decline_proof (
      ticket uuid PRIMARY KEY, merchant text NOT NULL, reference text NOT NULL,
      direction text NOT NULL CHECK(direction='PAY'), currency text NOT NULL, amount numeric(28,0) NOT NULL,
      outcome text NOT NULL CHECK(outcome='FAILED'), verified_at timestamptz NOT NULL,
      evidence text NOT NULL UNIQUE CHECK(evidence ~ '^[0-9a-f]{64}$'),
      attested timestamptz NOT NULL DEFAULT clock_timestamp() CHECK(attested>=verified_at),
      FOREIGN KEY(ticket,merchant,reference,direction,currency,amount,outcome,verified_at)
        REFERENCES public.r3_channel(ticket,merchant,reference,direction,currency,amount,outcome,verified_at)
    )`);
    await db.query('REVOKE ALL ON public.r3_decline_proof FROM PUBLIC');
  }
  async down(db: QueryRunner) {
    if (!db.isTransactionActive) throw new Error('支付终态卸载须使用事务');
    await db.query('LOCK TABLE public.r3_decline_proof IN ACCESS EXCLUSIVE MODE');
    const [proof] = await db.query('SELECT ticket FROM public.r3_decline_proof LIMIT 1');
    if (proof) throw new Error('已有失败证明，拒绝回退');
    await db.query('DROP TABLE public.r3_decline_proof');
    await db.query('DROP INDEX public.r3_channel_final_key');
  }
}
