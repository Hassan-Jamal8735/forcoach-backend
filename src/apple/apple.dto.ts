import { IsString, MaxLength } from 'class-validator';

export class AppleSyncDto {
  @IsString()
  @MaxLength(20000)
  signedTransaction!: string;
}
