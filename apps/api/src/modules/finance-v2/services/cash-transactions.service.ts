import { Injectable, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, QueryRunner } from 'typeorm';

import { FinCashTransactionEntity } from '../entities/fin-cash-transaction.entity';
import { QueryCashTransactionDto } from '../dto/cash-account.dto';
import { finiteCashNumber, returningRow } from './cash-balance.guard';

interface WriteTransactionParams {
  qr: QueryRunner;
  accountId: string;
  accountCode: string;
  accountName: string;
  companyCode: string;
  companyName: string | null;
  direction: 'IN' | 'OUT';
  sourceType: string;
  sourceId?: string | null;
  sourceNo?: string | null;
  currencyCode: string;
  amount: number;
  balanceAfter: number;
  remark?: string | null;
  createdBy?: string | null;
  transactionNumber?: string;
  transactionDate?: string;
}

/**
 * CashTransactionsService — Append-only 流水账本
 *
 * 所有写操作必须在外部 QueryRunner 事务内调用，保证原子性。
 * 读操作（list / getStatement）可独立调用。
 */
@Injectable()
export class CashTransactionsService {
  constructor(
    @InjectRepository(FinCashTransactionEntity)
    private readonly repo: Repository<FinCashTransactionEntity>,
    private readonly ds: DataSource,
  ) {}

  // ── 编号生成 ─────────────────────────────────────────────────────────────

  private async genTxnNo(qr: QueryRunner): Promise<string> {
    const now = new Date();
    const prefix = `TXN-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
    const row = await qr.query(
      `SELECT COUNT(*) cnt FROM fin_cash_transactions WHERE txn_no LIKE $1`,
      [`${prefix}%`],
    );
    const seq = String(Number(row[0]?.cnt ?? 0) + 1).padStart(6, '0');
    return `${prefix}-${seq}`;
  }

  // ── 写入流水（必须在事务内） ──────────────────────────────────────────────

  async writeTransaction(p: WriteTransactionParams): Promise<FinCashTransactionEntity> {
    const amount = finiteCashNumber(p.amount, 'amount');
    const balanceAfter = finiteCashNumber(p.balanceAfter, 'balance_after');
    const txnNo = p.transactionNumber ?? await this.genTxnNo(p.qr);

    const raw = await p.qr.query(
      `INSERT INTO fin_cash_transactions
         (txn_no, account_id, account_code, account_name,
          company_code, company_name,
          direction, source_type, source_id, source_no,
          currency_code, amount, balance_after, remark, created_by, txn_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
         COALESCE($16::date::timestamp AT TIME ZONE 'Asia/Vientiane',now()))
       RETURNING *`,
      [
        txnNo,
        p.accountId, p.accountCode, p.accountName,
        p.companyCode, p.companyName ?? null,
        p.direction, p.sourceType,
        p.sourceId ?? null, p.sourceNo ?? null,
        p.currencyCode,
        amount, balanceAfter,
        p.remark ?? null, p.createdBy ?? null, p.transactionDate ?? null,
      ],
    );

    return returningRow<FinCashTransactionEntity>(raw, '资金流水写入');
  }

  // ── 期初余额流水（非事务，创建账户后直接调用） ─────────────────────────────

  async writeOpeningBalance(params: {
    accountId: string;
    accountCode: string;
    accountName: string;
    companyCode: string;
    companyName: string | null;
    currencyCode: string;
    amount: number;
    createdBy: string | null;
  }): Promise<void> {
    const amount = finiteCashNumber(params.amount, 'amount');
    if (amount <= 0) return;

    const now = new Date();
    const prefix = `TXN-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
    const row = await this.ds.query(
      `SELECT COUNT(*) cnt FROM fin_cash_transactions WHERE txn_no LIKE $1`,
      [`${prefix}%`],
    );
    const seq = String(Number(row[0]?.cnt ?? 0) + 1).padStart(6, '0');
    const txnNo = `${prefix}-${seq}`;

    await this.ds.query(
      `INSERT INTO fin_cash_transactions
         (txn_no, account_id, account_code, account_name,
          company_code, company_name,
          direction, source_type, currency_code, amount, balance_after,
          remark, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,'IN','OPENING',$7,$8,$9,$10,$11)`,
      [
        txnNo,
        params.accountId, params.accountCode, params.accountName,
        params.companyCode, params.companyName ?? null,
        params.currencyCode,
        amount, amount,
        '期初余额',
        params.createdBy,
      ],
    );
  }

  // ── 分页查询 ──────────────────────────────────────────────────────────────

  async list(dto: QueryCashTransactionDto, companyCodes: string[] | null, includeFlockReceipts = true) {
    const page = dto.page ?? 1;
    const pageSize = dto.pageSize ?? 30;
    const offset = (page - 1) * pageSize;

    let sql = `
      SELECT id, txn_no, account_id, account_code, account_name,
             company_code, company_name,
             direction, source_type, source_id, source_no,
             currency_code, amount, balance_after,
             txn_date, remark, created_by, created_at
      FROM fin_cash_transactions
      WHERE 1=1
    `;
    const params: any[] = [];
    let idx = 1;

    if (companyCodes) {
      sql += ` AND company_code = ANY($${idx++})`;
      params.push(companyCodes);
    }
    if (!includeFlockReceipts) {
      sql += " AND NOT (source_type='AR_RECEIPT' AND COALESCE(source_no,'') LIKE 'FR-%')";
    }
    if (dto.accountId) {
      sql += ` AND account_id = $${idx++}`;
      params.push(dto.accountId);
    }
    if (dto.companyCode) {
      sql += ` AND company_code = $${idx++}`;
      params.push(dto.companyCode);
    }
    if (dto.direction) {
      sql += ` AND direction = $${idx++}`;
      params.push(dto.direction);
    }
    if (dto.sourceType) {
      sql += ` AND source_type = $${idx++}`;
      params.push(dto.sourceType);
    }
    if (dto.dateFrom) {
      sql += ` AND txn_date >= $${idx++}`;
      params.push(dto.dateFrom);
    }
    if (dto.dateTo) {
      sql += ` AND txn_date <= $${idx++}`;
      params.push(dto.dateTo + ' 23:59:59');
    }

    const countSql = sql.replace(
      /SELECT[\s\S]+?FROM fin_cash_transactions/,
      'SELECT COUNT(*) AS cnt FROM fin_cash_transactions',
    );
    const [countRes, rows] = await Promise.all([
      this.ds.query(countSql, params),
      this.ds.query(
        sql + ` ORDER BY created_at DESC, id DESC LIMIT $${idx} OFFSET $${idx + 1}`,
        [...params, pageSize, offset],
      ),
    ]);

    return {
      total: Number(countRes[0]?.cnt ?? 0),
      page,
      pageSize,
      items: rows,
    };
  }

  // ── 今日收支汇总 ─────────────────────────────────────────────────────────

  async getTodaySummary(companyCodes: string[] | null) {
    let where = `txn_date >= date_trunc('day', now()) AND txn_date < date_trunc('day', now()) + interval '1 day'`;
    const params: any[] = [];
    if (companyCodes) {
      where += ` AND company_code = ANY($1)`;
      params.push(companyCodes);
    }

    const rows = await this.ds.query(
      `SELECT direction,
              SUM(amount) total
       FROM fin_cash_transactions
       WHERE ${where}
       GROUP BY direction`,
      params,
    );

    const inRow = rows.find((r: any) => r.direction === 'IN');
    const outRow = rows.find((r: any) => r.direction === 'OUT');
    return {
      todayIn: Number(inRow?.total ?? 0),
      todayOut: Number(outRow?.total ?? 0),
    };
  }

  /**
   * 手工录入零散现金流水（出纳日常工作）
   * 不走 AR/AP 业务单据，直接写 fin_cash_transactions。
   * body: { account_code, direction (IN|OUT), amount, txn_date?, remark }
   */
  async createManual(body: any, userId: number, username: string) {
    const {
      account_code, direction, amount, txn_date, remark,
    } = body || {};
    if (!account_code || !direction || !amount) {
      throw new BadRequestException('account_code / direction / amount 必填');
    }
    if (direction !== 'IN' && direction !== 'OUT') {
      throw new BadRequestException('direction 必须为 IN 或 OUT');
    }
    const amt = finiteCashNumber(amount, 'amount');
    if (amt <= 0) {
      throw new BadRequestException('amount 必须为正数');
    }

    // 生成单号
    const dt = txn_date ? new Date(txn_date) : new Date();
    if (!Number.isFinite(dt.getTime())) throw new BadRequestException('txn_date 无效');
    const txnNo = `MAN-${dt.getFullYear()}${String(dt.getMonth() + 1).padStart(2, '0')}${String(dt.getDate()).padStart(2, '0')}-${Date.now().toString().slice(-6)}`;

    // 账户读取、行锁、快照和余额更新必须处于同一事务，防止并发丢更新。
    const after = await this.ds.transaction(async (mgr) => {
      const accRows = await mgr.query(
        `SELECT id, account_code, account_name, company_code, company_name,
                currency_code, current_balance
           FROM fin_cash_accounts WHERE account_code=$1 LIMIT 1 FOR UPDATE`,
        [account_code],
      );
      const acc = accRows[0];
      if (!acc) throw new BadRequestException(`资金账户 ${account_code} 不存在`);
      const before = finiteCashNumber(acc.current_balance, 'current_balance');
      const nextBalance = finiteCashNumber(
        direction === 'IN' ? before + amt : before - amt,
        'balance_after',
      );
      await mgr.query(
        `INSERT INTO fin_cash_transactions
           (txn_no, account_id, account_code, account_name, company_code, company_name,
            direction, source_type, currency_code, amount, balance_after, txn_date,
            remark, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'MANUAL', $8, $9, $10, $11, $12, $13)`,
        [txnNo, acc.id, acc.account_code, acc.account_name,
         acc.company_code, acc.company_name,
         direction, acc.currency_code, amt, nextBalance,
         dt.toISOString(), remark || '手工录入', username],
      );
      await mgr.query(
        `UPDATE fin_cash_accounts
            SET current_balance = $1, updated_at = now(), updated_by = $2
          WHERE id = $3`,
        [nextBalance, username, acc.id],
      );
      return nextBalance;
    });

    return {
      code: 200,
      msg: '已录入',
      data: { txn_no: txnNo, balance_after: after },
    };
  }
}
