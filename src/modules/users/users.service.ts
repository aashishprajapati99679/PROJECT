import {
  Injectable,
  Inject,
  ConflictException,
  BadRequestException,
  InternalServerErrorException,
} from '@nestjs/common';

import { DataSource } from 'typeorm';
import { Redis } from 'ioredis';

import { createHmac, randomUUID, timingSafeEqual } from 'crypto';

import * as bcrypt from 'bcrypt';

import { REDIS_CLIENT } from '../../redis/redis.provider.js';
import { SmsService } from '../sms/sms.service.js';

import { UserRegistationDto } from './dto/userRegistationDto.js';
import { VerifyOtpDto } from '../sms/verifyotpDto.js';
import { UserLoginDto } from './dto/userLoginDto.js';
import { JwtService } from '@nestjs/jwt';
import { ForgetPasswordSendOtpDto } from './dto/forgetPasswordSendOtpDto.js';
import { ForgetPasswordVerifyOtpDto } from './dto/forgetPasswodVerifyOtp.js';
import { UpdateResetPasswordDto } from './dto/updateResetPasswordDto.js';

@Injectable()
export class UsersService {
  constructor(
    private readonly dataSource: DataSource,
    @Inject(REDIS_CLIENT)
    private readonly redis: Redis,
    private readonly smsService: SmsService,
    private readonly jwtService: JwtService,
  ) {}

  // Hash the OTP
  private hashOtp(otp: string): string {
    const secret = process.env.OTP_SECRET;
    if (!secret) {
      throw new InternalServerErrorException('OPT secret key not found!!');
    }
    return createHmac('sha256', secret).update(otp).digest('hex');
  }

  private compareOtp(otp: string, storehash: string): boolean {
    const hashed = this.hashOtp(otp);
    const currentBuffer = Buffer.from(hashed, 'hex');
    const storedBuffer = Buffer.from(storehash, 'hex');

    if (currentBuffer.length !== storedBuffer.length) {
      return false;
    }

    return timingSafeEqual(currentBuffer, storedBuffer);
  }

  async registerUser(userRegistationDto: UserRegistationDto) {
    const { fname, lname, mobileno, email, password } = userRegistationDto;

    if (
      !userRegistationDto.lname ||
      !userRegistationDto.email ||
      !userRegistationDto.fname ||
      !userRegistationDto.mobileno ||
      !userRegistationDto.mobileno
    ) {
      throw new Error('All Filed are required!!');
    }

    const isExisting: Array<{ email: string; mobileno: string }> =
      await this.dataSource.query(
        `SELECT * FROM "user" WHERE email = $1 OR mobileno = $2`,
        [userRegistationDto.email, userRegistationDto.mobileno],
      );
    if (isExisting.length > 0) {
      if (isExisting.some((user) => user.email === email)) {
        throw new ConflictException('Email already registered');
      }

      if (isExisting.some((user) => user.mobileno === mobileno)) {
        throw new ConflictException('Mobile number already registered');
      }
    }

    //cool down
    const cooldownKey = `otp:cooldown:${userRegistationDto.mobileno}`;
    const cooldown = await this.redis.set(cooldownKey, '1', 'EX', 60, 'NX');
    if (!cooldown) {
      throw new Error('To many Request plesae wait 60 sec!!');
    }

    const redisKey = `otp:register:${userRegistationDto.mobileno}`;
    try {
      const otp = this.smsService.generateOtp();
      const hashPassword = await bcrypt.hash(userRegistationDto.password, 10);
      const otpHash = this.hashOtp(otp);

      const pendingData = {
        fname,
        lname,
        mobileno,
        email,
        password: hashPassword,
        otpHash,
      };
      await this.redis.set(redisKey, JSON.stringify(pendingData), 'EX', 600);

      // 7. Reset old attempts
      await this.redis.del(`otp:attempts:${mobileno}`);
      const sentOtp = await this.smsService.sendOtp(mobileno, otp);

      if (!sentOtp) {
        await this.redis.del(redisKey);

        await this.redis.del(cooldownKey);

        throw new InternalServerErrorException(
          'Unable to send OTP. Please try again.',
        );
      }

      return {
        success: true,
        message: 'OTP sent successfully',
        expiresIn: 600,
        resendAfter: 60,
      };
    } catch (error) {
      await this.redis.del(redisKey);
      await this.redis.del(cooldownKey);

      throw error;
    }
  }

  async verifyOtp(verifyOtpDto: VerifyOtpDto) {
    const { mobileno, otp } = verifyOtpDto;
    const redisKey = `otp:register:${mobileno}`;
    const attemptsKey = `otp:attempts:${mobileno}`;
    const pendingdata = await this.redis.get(redisKey);

    if (!pendingdata) {
      throw new BadRequestException('OTP expired or registration not found');
    }

    const attempt = await this.redis.incr(attemptsKey);
    if (attempt === 1) {
      await this.redis.expire(attemptsKey, 600);
    }
    if (attempt > 5) {
      await this.redis.del(redisKey);
      await this.redis.del(attemptsKey);
      await this.redis.del(`otp:cooldown:${mobileno}`);

      throw new Error(
        'Maximum OTP attempts exceeded. Please request a new OTP.',
      );
    }

    const registation = JSON.parse(pendingdata);
    if (!this.compareOtp(otp, registation.otpHash)) {
      throw new BadRequestException(
        `Invalid OTP. ${5 - attempt} attempts remaining`,
      );
    }
    try {
      const result = await this.dataSource.query(
        `INSERT INTO "user" (fname, lname, mobileno, email, password) VALUES ($1 , $2 , $3 , $4 , $5) RETURNING id , fname , lname , mobileno , email , "createdAt"`,
        [
          registation.fname,
          registation.lname,
          registation.mobileno,
          registation.email,
          registation.password,
        ],
      );
      // 6. Delete temporary Redis records
      await this.redis.del(redisKey);

      await this.redis.del(attemptsKey);

      await this.redis.del(`otp:cooldown:${mobileno}`);
      const payload = {
        sub: registation.mobileno,
        email: registation.email,
      };
      const accessRoken = await this.jwtService.signAsync(payload);
      return {
        success: true,
        message: 'Registration successful',
        user: result[0],
        access_token: accessRoken,
      };
    } catch (error) {
      const dbError = error as { code?: string };

      if (dbError.code === '23505') {
        await this.redis.del(redisKey);
        await this.redis.del(attemptsKey);

        throw new ConflictException(
          'Email or mobile number already registered',
        );
      }

      throw error;
    }
  }

  async loginUser(userLoginDto: UserLoginDto) {
    try {
      const { email, password } = userLoginDto;
      const isExisting: Array<UserRegistationDto> = await this.dataSource.query(
        `SELECT * FROM "user" WHERE email = $1`,
        [email],
      );
      if (isExisting.length === 0) {
        throw new Error('User Not Found');
      }

      const user: UserRegistationDto = isExisting[0];
      const payload = {
        sub: user.mobileno,
        email: user.email,
      };

      const accessToken = await this.jwtService.signAsync(payload);

      const isMatch = await bcrypt.compare(password, user.password);
      if (!isMatch) {
        throw new Error('Invalid Password or Username');
      }
      return {
        message: 'User Login Successfully',
        access_token: accessToken,
        user: {
          fname: user.fname,
          lname: user.lname,
          mobileno: user.mobileno,
          email: user.email,
        },
      };
    } catch (error: unknown) {
      return {
        message:
          error instanceof Error
            ? error.message
            : 'An unexpected error occurred',
      };
    }
  }


  //Used to send OTP to user for forget password
  async forgetPasswordSendOtp(forgetPasswordSendOtpDto: ForgetPasswordSendOtpDto,) {
    const { mobileno, email } = forgetPasswordSendOtpDto;
    const isExisting: Array<UserRegistationDto & { id: number }> =
      await this.dataSource.query(`SELECT * FROM "user" WHERE mobileno  = $1 AND email = $2`,[mobileno, email],);
    if (isExisting.length < 0) {
      throw new Error('Invalid User Name or Password');
      return;
    }
    // redis key to store on redis
    const redisKey = `otp:forget:${mobileno}`;
    const cooldownKey = `otp:forget:cooldown:${mobileno}`;
    const attemptKey = `otp:forget:attempts:${mobileno}`;
    const cooldown = await this.redis.set(cooldownKey, '1', 'EX', 60, 'NX');
    if (!cooldown) {
      throw new BadRequestException(
        'Please wait 60 second requesting another OTP',
      );
    }
    try {
      // step : 1 genrate OTP
      const otp = this.smsService.generateOtp();
      // step : 2 Hash OTP
      const otpHash = this.hashOtp(otp);
      const pendingData = {
        userId: isExisting[0].id,
        email: isExisting[0].email,
        mobileno: isExisting[0].mobileno,
        otpHash,
      };

      // step 3 : stroe the pending data and with redis key like otp:forget:9967337082 : {1 , aashishprajapati99679@gmail.com , 9967337082 , 10212}
      await this.redis.set(redisKey, JSON.stringify(pendingData), 'EX', 600);

      // Reset previous attemps
      await this.redis.del(attemptKey);

      const sentOtp = await this.smsService.sendOtp(mobileno, otp);

      if (!sentOtp) {
        throw new InternalServerErrorException('Unable to send OTP');
      }

      return {
        success: true,
        message: 'Password reset OTP sent successFully',
        expiresIn: 600,
        resendAfter: 60,
      };
    } catch (error) {
      await this.redis.del(redisKey);
      await this.redis.del(cooldownKey);
      throw error;
    }
  }


  async verifyForgetPasswordOtp(forgetPasswordVerifyOtpDto : ForgetPasswordVerifyOtpDto){
    const { mobileno , email , otp} = forgetPasswordVerifyOtpDto;
    const redisKey = `otp:forget:${mobileno}`;
    const attemptsKey = `otp:forget:attempts:${mobileno}`;
    const cooldownKey = `otp:forget:cooldown:${mobileno}`;
    try{
    const pendingdata = await this.redis.get(redisKey);
       
    if (!pendingdata) {
      throw new BadRequestException('OTP expired or not found');
    }

    const pending = JSON.parse(pendingdata);

    if(pending.email !== email || pending.mobileno !== mobileno){
      throw new BadRequestException('Invalid email or mobile number');
    }
    const attempt = await this.redis.incr(attemptsKey);
    if (attempt === 1) {
      await this.redis.expire(attemptsKey, 600);
    }
    if (attempt > 5){
      await this.redis.del(redisKey);
      await this.redis.del(attemptsKey);
      await this.redis.del(cooldownKey);
      throw new BadRequestException('Maximum OTP attempts exceeded. Please request a new OTP.');
    }

    const enterOtpHash = this.hashOtp(otp);
    const storedOtpHash = Buffer.from(pending.otpHash , 'hex');
    const enteredOtpHash = Buffer.from(enterOtpHash , 'hex');
    
    const isValidOtp = storedOtpHash.length === enteredOtpHash.length && timingSafeEqual(storedOtpHash , enteredOtpHash);
    if(!isValidOtp){
      throw new BadRequestException(`Invalid OTP. ${5 - attempt} attempts remaining`);
    }


    await this.redis.del(redisKey);
    await this.redis.del(attemptsKey);
    await this.redis.del(cooldownKey);

    const jti = randomUUID(); 
    await this.redis.set(`reset-jti:${pending.userId}`,jti, 'EX', 600);
    
    const resetToken = await this.jwtService.signAsync({sub : pending.userId , purpose: 'reset-this-password', jti} , {secret : process.env.RESET_JWT_SECRET, expiresIn : '10m'});

    return{
      success : true,
      message : 'OTP verified successfully',
      resetToken : resetToken
    }
    }catch(error){
      throw error;
    }
  }


  async updateResetPassword(updateResetPasswordDto : UpdateResetPasswordDto){
    const { resetToken , newPassword } = updateResetPasswordDto;
    try{
      
      const decoded = await this.jwtService.verifyAsync(resetToken , {secret : process.env.RESET_JWT_SECRET});
      if(!decoded.sub || decoded.purpose !== 'reset-this-password'){
        throw new BadRequestException('Invalid reset token');
      }
      const storedJti = await this.redis.get(`reset-jti:${decoded.sub}`);
      if(!storedJti || storedJti !== decoded.jti){
        throw new BadRequestException('Invalid or expired reset token');
      }

      const hashPassword = await bcrypt.hash(newPassword , 10);
      const result = await this.dataSource.query(`UPDATE "user" SET password = $1 WHERE id = $2 RETURNING id , fname , lname , mobileno , email , "createdAt" `, [hashPassword, decoded.sub] );

      if(result.length === 0){
        throw new BadRequestException('User not found');
      }

      await this.redis.del(`reset-jti:${decoded.sub}`);

      return{
        success : true,
        message : 'Password updated successfully',
        user : result[0]
      }

    }catch(error){
       if (
      error instanceof BadRequestException
    ) {
      throw error;
    }

    throw new BadRequestException(
      'Invalid or expired password reset token',
    );
    }
  }











}


