import Joi from 'joi';

export const registerSchema = Joi.object({
  email: Joi.string().email().required(),

  password: Joi.string().min(6).max(32).required(),
});

export const loginSchema = Joi.object({
  email: Joi.string().trim().lowercase().max(160).pattern(/^[\p{L}\p{N}._+@-]+$/u).required(),

  password: Joi.string().max(72, 'utf8').required(),
});

export const changePasswordSchema = Joi.object({
  currentPassword: Joi.string().required(),
  newPassword: Joi.string().min(6).max(64).required(),
});
