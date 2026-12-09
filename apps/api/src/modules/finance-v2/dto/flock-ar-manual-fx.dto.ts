import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsDateString, IsIn, IsInt, IsOptional, IsString, Matches, MaxLength, Min, ValidateNested } from 'class-validator';

const companyCodePattern = /^[A-Z0-9][A-Z0-9_-]{1,63}$/;
const requestKeyPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const ratePattern = /^\d{1,10}(?:\.\d{1,8})?$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

export class FlockArManualFxExpectedDayDto {
  @IsString() @Matches(datePattern)
  date: string;

  @IsOptional() @IsInt() @Min(1)
  quoteRevision: number | null;

  @IsOptional() @IsInt() @Min(1)
  decisionVersion: number | null;
}

export class ReadFlockArManualFxRequestsDto {
  @IsString() @Matches(companyCodePattern)
  companyCode: string;
}

export class PreviewFlockArManualFxRangeDto extends ReadFlockArManualFxRequestsDto {
  @IsDateString({ strict: true }) @Matches(datePattern)
  validFrom: string;

  /** Inclusive final valid business date. */
  @IsDateString({ strict: true }) @Matches(datePattern)
  validThrough: string;
}

export class SubmitFlockArManualFxRangeDto extends PreviewFlockArManualFxRangeDto {
  @IsIn(['PUBLISH', 'REPLACE', 'STOP'])
  kind: 'PUBLISH' | 'REPLACE' | 'STOP';

  @IsOptional() @IsString() @Matches(ratePattern)
  rate?: string;

  @IsString() @MaxLength(250)
  sourceReference: string;

  @IsString() @Matches(requestKeyPattern)
  requestKey: string;

  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(31) @ValidateNested({ each: true }) @Type(() => FlockArManualFxExpectedDayDto)
  expectedDays: FlockArManualFxExpectedDayDto[];
}

export class DecideFlockArManualFxRangeDto {
  @IsString() @Matches(companyCodePattern)
  companyCode: string;

  @IsIn(['APPROVED', 'REJECTED'])
  decision: 'APPROVED' | 'REJECTED';

  @IsString() @MaxLength(250)
  sourceReference: string;

  @IsString() @Matches(requestKeyPattern)
  requestKey: string;
}
