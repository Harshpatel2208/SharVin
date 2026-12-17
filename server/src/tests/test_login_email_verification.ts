import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import bcrypt from 'bcryptjs';
import { prisma } from '../db';
import { AuthService } from '../modules/auth/auth.service';
import { BrevoRecipientRejectedError, EmailService } from '../services/email.service';

test('password login recovers unverified accounts without granting a session early', async (t) => {
  const db = new URL(process.env.DATABASE_URL || '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(db.hostname) &&
    /^sharvin_test_[a-f0-9]+$/.test(db.searchParams.get('schema') || ''), 'Use an isolated local test schema.');
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'isolated-test-secret-with-at-least-32-characters';
  const ids: string[] = [];
  let code = '';
  let sends = 0;
  let rejectRecipient = false;
  t.mock.method(EmailService, 'assertEmailDomainHasMx', async () => {});
  t.mock.method(EmailService, 'assertConfigured', () => {});
  t.mock.method(EmailService, 'sendVerificationOtpEmail', async (_email: string, _name: string, _business: string, _role: string, otp: string) => {
    sends++;
    if (rejectRecipient) throw new BrevoRecipientRejectedError();
    code = otp;
  });
  try {
    const password = 'TestPassword123';
    const passwordHash = await bcrypt.hash(password, 4);
    const makeUser = async (approvalStatus = 'APPROVED') => {
      const user = await prisma.user.create({ data: {
        email: `login-${randomUUID()}@example.com`, fullName: 'Verification fixture', userType: 'retailer',
        passwordHash, isActive: true, isEmailVerified: false, approvalStatus,
      } });
      ids.push(user.id);
      return user;
    };
    const user = await makeUser();
    const identifier = user.email!;
    await assert.rejects(AuthService.login({ identifier, password: 'wrong' }), /Invalid credentials/);
    assert.equal(sends, 0);
    const pending = await AuthService.login({ identifier, password });
    assert.ok('status' in pending && pending.status === 'PENDING_VERIFICATION');
    assert.equal(pending.email, identifier);
    assert.equal('token' in pending, false);
    assert.equal(sends, 1);
    await AuthService.login({ identifier, password });
    assert.equal(sends, 1, 'resends respect the cooldown');
    await assert.rejects(AuthService.verifyEmail(identifier, code === '000000' ? '111111' : '000000'));
    const verified = await AuthService.verifyEmail(identifier, code);
    assert.equal(verified.status, 'ACTIVE');
    const login = await AuthService.login({ identifier, password });
    assert.ok('token' in login && login.token);
    assert.equal(sends, 1, 'verified accounts do not receive another code');

    const awaitingApproval = await makeUser('PENDING');
    await AuthService.login({ identifier: awaitingApproval.email!, password });
    assert.equal((await AuthService.verifyEmail(awaitingApproval.email!, code)).status, 'PENDING_APPROVAL');
    await assert.rejects(AuthService.login({ identifier: awaitingApproval.email!, password }), /approval is pending/);

    const failedDelivery = await makeUser();
    rejectRecipient = true;
    const failed = await AuthService.login({ identifier: failedDelivery.email!, password });
    assert.ok('status' in failed && failed.status === 'PENDING_VERIFICATION' && failed.deliveryFailed);
    const retained = await prisma.user.findUniqueOrThrow({ where: { id: failedDelivery.id } });
    assert.equal(retained.verificationOtp, null);
    assert.equal(retained.isEmailVerified, false);

    await prisma.user.update({ where: { id: failedDelivery.id }, data: { isActive: false } });
    await assert.rejects(AuthService.login({ identifier: failedDelivery.email!, password }), /Invalid credentials/);
  } finally {
    if (previousSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previousSecret;
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  }
});
