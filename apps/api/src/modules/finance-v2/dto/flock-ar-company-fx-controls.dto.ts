import { Type } from 'class-transformer';
import { IsDateString, IsInt, IsOptional, IsString, Matches, MaxLength, Min } from 'class-validator';

const companyCode = /^[A-Z0-9][A-Z0-9_-]{1,63}$/;
const requestKey = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const rate = /^\d{1,10}(?:\.\d{1,8})?$/;

export class ReadFlockArCompanyFxControlsDto {
  @IsString() @Matches(companyCode)
  companyCode: string;

  @IsDateString({ strict: true })
  rateDate: string;
}

/** A direct quotation whose fixed meaning is 1 LAK = rate CNY. */
export class ApproveFlockArCompanyFxQuoteDto {
  @IsString() @Matches(companyCode)
  companyCode: string;

  @IsDateString({ strict: true })
  rateDate: string;

  @IsString() @Matches(rate)
  rate: string;

  @IsString() @MaxLength(250)
  sourceReference: string;

  @IsString() @Matches(requestKey)
  requestKey: string;

  @Type(() => Number) @IsInt() @Min(0)
  expectedRevision: number;

  /** Required only for continuation outside an active new-business policy. */
  @IsOptional() @IsString() @Matches(/^\d{1,20}$/)
  continuationInvoiceId?: string;

  /** A paid invoice may continue only for this exact, confirmed unreversed receipt. */
  @IsOptional() @IsString() @Matches(/^\d{1,20}$/)
  continuationReceiptId?: string;
}

export class OpenFlockArCompanyFxPeriodDto {
  @IsString() @Matches(companyCode)
  companyCode: string;

  /** Calendar month in the company finance timezone (Asia/Vientiane), first day only. */
  @IsDateString({ strict: true })
  periodMonth: string;

  @IsString() @MaxLength(250)
  sourceReference: string;

  @IsString() @Matches(requestKey)
  requestKey: string;

  @Type(() => Number) @IsInt() @Min(0)
  expectedVersion: number;
}
