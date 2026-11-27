/* eslint-disable no-console */
/**
 * Secure administrative provisioning.
 *
 * Admin accounts can never be created through public registration or Google
 * OAuth. This script is the only way to mint one — it must be run by an operator
 * with server/database access.
 *
 * Usage:
 *   npm run create-admin -- --email admin@yourdomain.com --name "Ops Admin"
 *   ADMIN_PASSWORD=... npm run create-admin -- --email admin@yourdomain.com
 *
 * The password is read from ADMIN_PASSWORD or prompted for. Existing admins can
 * be updated the same way (idempotent upsert on the email address).
 */
import { PrismaClient, Role, UserStatus } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { createInterface } from 'node:readline/promises';

const prisma = new PrismaClient();

function arg(name: string) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function promptPassword() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const value = await rl.question('Admin password (min 12 chars): ');
    return value;
  } finally {
    rl.close();
  }
}

async function main() {
  const email = arg('email')?.trim().toLowerCase();
  const name = arg('name')?.trim() ?? 'Administrator';
  const password = process.env.ADMIN_PASSWORD ?? (await promptPassword());

  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new Error('A valid --email is required.');
  }
  if (!password || password.length < 12) {
    throw new Error('Admin passwords must be at least 12 characters.');
  }

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing && existing.role !== Role.ADMIN) {
    throw new Error('That email already belongs to a non-admin account. Refusing to escalate its role.');
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const user = await prisma.user.upsert({
    where: { email },
    create: {
      email,
      name,
      passwordHash,
      role: Role.ADMIN,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
    },
    update: {
      passwordHash,
      role: Role.ADMIN,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
    },
    select: { id: true, email: true, role: true },
  });

  // Any previous sessions for this admin are invalidated.
  await prisma.refreshToken.updateMany({
    where: { userId: user.id, revokedAt: null },
    data: { revokedAt: new Date() },
  });

  console.log(`✅ Admin ready: ${user.email} (${user.role})`);
}

main()
  .catch((error) => {
    console.error('❌', (error as Error).message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
