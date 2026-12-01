import { IsNotEmpty, IsString, MaxLength, MinLength } from "class-validator";


export class UpdateResetPasswordDto {

    @IsNotEmpty()
    @IsString()
    resetToken: string;

    @IsString()
    @IsNotEmpty()
    @MinLength(8)
    @MaxLength(72)
    newPassword: string;

}