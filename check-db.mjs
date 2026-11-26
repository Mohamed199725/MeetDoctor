import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();

try {
  const tables = await db.$queryRaw`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' ORDER BY table_name
  `;
  console.log("TABLES:", tables.map((t) => t.table_name).join(", "));

  const userCount = await db.user.count();
  console.log("User rows:", userCount);

  // The exact call that was failing
  const probe = await db.user.findUnique({
    where: { clerkUserId: "__probe__" },
  });
  console.log("user.findUnique() OK ->", probe);
} catch (e) {
  console.error("FAILED:", e.message);
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
