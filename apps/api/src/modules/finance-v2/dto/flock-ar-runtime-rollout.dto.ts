import { Type } from 'class-transformer';
import { IsIn, IsInt, IsNotEmpty, IsString, Matches, MaxLength, Min } from 'class-validator';

export class ReadFlockArRuntimeRolloutDto {
  @IsString() @IsNotEmpty() @MaxLength(64)
  companyCode: string;

  @IsIn(['CNY', 'LAK'])
  currencyCode: 'CNY' | 'LAK';
}

export class ActOnFlockArRuntimeRolloutDto extends ReadFlockArRuntimeRolloutDto {
  @IsIn(['ACTIVATED', 'HOLD'])
  action: 'ACTIVATED' | 'HOLD';

  @IsString() @IsNotEmpty() @MaxLength(250)
  sourceReference: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  expectedFinanceDate: string;

  @Type(() => Number) @IsInt() @Min(0)
  expectedVersion: number;
}
