import { describe, it, expect, vi } from 'vitest';
import {
  validateBotEnvironment,
  validateServerEnvironment,
} from '../src/env.js';

describe('Environment Validation (src/env.js)', () => {
  const validBotEnv = {
    DISCORD_TOKEN: 'valid_bot_token_1234567890',
    UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
    UPSTASH_REDIS_REST_TOKEN: 'valid_token_123',
  };

  const validServerEnv = {
    DISCORD_CLIENT_ID: '123456789012345678',
    DISCORD_CLIENT_SECRET: 'valid_client_secret_xyz',
    DISCORD_REDIRECT_URI: 'https://example.com/auth/callback',
    SESSION_SECRET: 'super_secret_session_key_that_is_at_least_32_characters_long',
    UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
    UPSTASH_REDIS_REST_TOKEN: 'valid_token_123',
  };

  describe('validateBotEnvironment', () => {
    it('passes with minimal valid bot environment in development', () => {
      expect(() => validateBotEnvironment({ ...validBotEnv, NODE_ENV: 'development' })).not.toThrow();
    });

    it('throws error when DISCORD_TOKEN is missing or blank', () => {
      expect(() => validateBotEnvironment({})).toThrow(/Missing required env: DISCORD_TOKEN/);
      expect(() => validateBotEnvironment({ DISCORD_TOKEN: '   ' })).toThrow(/Missing required env: DISCORD_TOKEN/);
    });

    it('requires UPSTASH credentials in both development and production mode (ConfigStore parity)', () => {
      expect(() => validateBotEnvironment({
        DISCORD_TOKEN: 'valid_bot_token_1234567890',
        NODE_ENV: 'development',
      })).toThrow(/UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN/);

      const prodEnv = {
        DISCORD_TOKEN: 'valid_bot_token_1234567890',
        NODE_ENV: 'production',
      };
      expect(() => validateBotEnvironment(prodEnv)).toThrow(/UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN/);

      const prodEnvWithRedis = {
        ...validBotEnv,
        CONFIG_ENCRYPTION_KEY: 'prod_encryption_key_32_bytes_minimum_value',
        NODE_ENV: 'production',
      };
      expect(() => validateBotEnvironment(prodEnvWithRedis)).not.toThrow();
      expect(() => validateBotEnvironment({ ...validBotEnv, NODE_ENV: 'production' }))
        .toThrow(/Missing required env: CONFIG_ENCRYPTION_KEY/);
    });

    it('warns when placeholder or weak credentials are used', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const weakEnv = {
        DISCORD_TOKEN: 'your_discord_bot_token',
        RIOT_API_KEY: 'dev-secret-change-me',
        UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
        UPSTASH_REDIS_REST_TOKEN: 'valid_token_123',
      };

      expect(() => validateBotEnvironment(weakEnv)).not.toThrow();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Placeholder/weak values detected'));
      warnSpy.mockRestore();
    });
  });

  describe('validateServerEnvironment', () => {
    it('passes with valid server environment in development', () => {
      expect(() => validateServerEnvironment({ ...validServerEnv, NODE_ENV: 'development' })).not.toThrow();
    });

    it('throws error when required server variables are missing', () => {
      expect(() => validateServerEnvironment({})).toThrow(/Missing required env: DISCORD_CLIENT_ID/);
      
      const partial = {
        DISCORD_CLIENT_ID: '123',
      };
      expect(() => validateServerEnvironment(partial)).toThrow(/DISCORD_CLIENT_SECRET, DISCORD_REDIRECT_URI, SESSION_SECRET/);
    });

    it('requires UPSTASH in both development and production for server process (ConfigStore parity)', () => {
      expect(() => validateServerEnvironment({
        DISCORD_CLIENT_ID: '123456789012345678',
        DISCORD_CLIENT_SECRET: 'valid_client_secret_xyz',
        DISCORD_REDIRECT_URI: 'https://example.com/auth/callback',
        SESSION_SECRET: 'super_secret_session_key_that_is_at_least_32_characters_long',
        NODE_ENV: 'development',
      })).toThrow(/UPSTASH_REDIS_REST_URL/);

      const prodEnv = {
        DISCORD_CLIENT_ID: '123456789012345678',
        DISCORD_CLIENT_SECRET: 'valid_client_secret_xyz',
        DISCORD_REDIRECT_URI: 'https://example.com/auth/callback',
        SESSION_SECRET: 'super_secret_session_key_that_is_at_least_32_characters_long',
        NODE_ENV: 'production',
      };
      expect(() => validateServerEnvironment(prodEnv)).toThrow(/UPSTASH_REDIS_REST_URL/);

      const validProdServer = {
        ...validServerEnv,
        CONFIG_ENCRYPTION_KEY: 'prod_encryption_key_32_bytes_minimum_value',
        NODE_ENV: 'production',
      };
      expect(() => validateServerEnvironment(validProdServer)).not.toThrow();
      expect(() => validateServerEnvironment({ ...validServerEnv, NODE_ENV: 'production' }))
        .toThrow(/Missing required env: CONFIG_ENCRYPTION_KEY/);
      expect(() => validateServerEnvironment({
        ...validProdServer,
        SESSION_SECRET: 'short_secret',
      })).toThrow(/Placeholder\/weak required env in production: SESSION_SECRET/);
    });

    it('warns when SESSION_SECRET is too short (< 32 chars) or uses placeholder', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const shortSecretEnv = {
        ...validServerEnv,
        SESSION_SECRET: 'short_secret',
      };

      expect(() => validateServerEnvironment(shortSecretEnv)).not.toThrow();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('SESSION_SECRET (quá ngắn, cần ≥32 ký tự)'));

      const placeholderEnv = {
        ...validServerEnv,
        DISCORD_CLIENT_SECRET: 'your_application_client_secret',
      };
      expect(() => validateServerEnvironment(placeholderEnv)).not.toThrow();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Placeholder/weak values'));
      warnSpy.mockRestore();
    });
  });
});
