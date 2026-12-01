import { describe, expect, it } from 'vitest';
import { LoginBody, RegisterBody, Role } from './auth.js';
import { HealthResponse } from './health.js';

describe('RegisterBody', () => {
  const valid = { tenantName: 'Acme Store', email: 'Owner@Acme.com ', password: 'correct-horse-9' };

  it('accepts a valid payload and normalises email', () => {
    expect(RegisterBody.parse(valid).email).toBe('owner@acme.com');
  });
  it('rejects a short password', () => {
    expect(RegisterBody.safeParse({ ...valid, password: 'short1' }).success).toBe(false);
  });
  it('rejects an over-long password (argon2 DoS guard)', () => {
    expect(RegisterBody.safeParse({ ...valid, password: 'a1'.repeat(65) }).success).toBe(false);
  });
  it('rejects invalid email', () => {
    expect(RegisterBody.safeParse({ ...valid, email: 'nope' }).success).toBe(false);
  });
  it('rejects unknown keys (strict)', () => {
    expect(RegisterBody.safeParse({ ...valid, role: 'platform_admin' }).success).toBe(false);
  });
  it('rejects empty tenant name', () => {
    expect(RegisterBody.safeParse({ ...valid, tenantName: '  ' }).success).toBe(false);
  });
});

describe('LoginBody', () => {
  it('requires email and password', () => {
    expect(LoginBody.safeParse({ email: 'a@b.co' }).success).toBe(false);
    expect(LoginBody.safeParse({ email: 'a@b.co', password: 'x' }).success).toBe(true);
  });
});

describe('Role', () => {
  it('has the four roles', () => {
    expect(Role.options).toEqual(['owner', 'admin', 'agent', 'platform_admin']);
  });
});

describe('HealthResponse', () => {
  it('parses an ok response', () => {
    expect(
      HealthResponse.parse({ status: 'ok', db: 'ok', version: '0.0.0', uptimeSec: 1 }).status,
    ).toBe('ok');
  });
});
