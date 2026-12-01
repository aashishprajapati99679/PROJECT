import { IsNotEmpty, IsString, Matches } from "class-validator";


export class ForgetPasswordVerifyOtpDto{
    @IsString()
        @Matches(/^[0-9]{10}$/, {
                message: 'Mobile number must contain exactly 10 digits',
            })
        mobileno : string;
    
        @IsString()
        @IsNotEmpty()
        email : string;

        @IsString()
        @IsNotEmpty()
        otp : string;
}