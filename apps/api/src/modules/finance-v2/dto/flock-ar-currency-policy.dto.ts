import { IsDateString, IsInt, IsIn, IsString, MaxLength, Min } from 'class-validator';
import { Type } from 'class-transformer';

export type FlockArCurrency = 'CNY' | 'LAK';

export class SubmitFlockArCurrencyPolicyDto {
  @IsString() @MaxLength(64)
  companyCode: string;

  @IsIn(['CNY', 'LAK'])
  currencyCode: FlockArCurrency;

  @IsDateString({ strict: true })
  validFrom: string;

  @IsDateString({ strict: true })
  validThroughExclusive: string;

  @IsString() @MaxLength(250)
  approvalReference: string;

  @IsString() @MaxLength(100)
  requestKey: string;

  @Type(() => Number) @IsInt() @Min(0)
  expectedVersion: number;
}

export class ApproveFlockArCurrencyPolicyDto {
  @IsString() @MaxLength(64)
  companyCode: string;

  @IsIn(['CNY', 'LAK'])
  currencyCode: FlockArCurrency;

  @Type(() => Number) @IsInt() @Min(0)
  expectedVersion: number;
}

export class RejectFlockArCurrencyPolicyDto extends ApproveFlockArCurrencyPolicyDto {
  @IsString() @MaxLength(250)
  decisionReference: string;
}

export class SuspendFlockArCurrencyPolicyDto extends ApproveFlockArCurrencyPolicyDto {
  @IsDateString({ strict: true })
  effectiveDate: string;

  @IsString() @MaxLength(250)
  decisionReference: string;
}
