import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();

// Mirrors verifyAdmin() in actions/admin.js
const user = await db.user.findUnique({
  where: { clerkUserId: "user_3Li5rM7YUpe5rZUi31C6Gp9rrKx" },
});

console.log("verifyAdmin() would return:", user?.role === "ADMIN");
console.log("role:", user?.role);

// Data the admin panel will render
const [pending, verified, payouts] = await Promise.all([
  db.user.count({ where: { role: "DOCTOR", verificationStatus: "PENDING" } }),
  db.user.count({ where: { role: "DOCTOR", verificationStatus: "VERIFIED" } }),
  db.payout.count({ where: { status: "PROCESSING" } }),
]);
console.log({
  pendingDoctors: pending,
  verifiedDoctors: verified,
  pendingPayouts: payouts,
});

await db.$disconnect();
