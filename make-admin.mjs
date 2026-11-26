import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();

const clerkUserId = process.argv[2];

if (!clerkUserId) {
  console.error("Usage: node make-admin.mjs <clerk_user_id>");
  console.error("   or: node make-admin.mjs --list   (show all users)");
  process.exit(1);
}

try {
  if (clerkUserId === "--list") {
    const users = await db.user.findMany({
      select: {
        id: true,
        clerkUserId: true,
        email: true,
        name: true,
        role: true,
      },
      orderBy: { createdAt: "asc" },
    });
    if (users.length === 0) {
      console.log("No users yet. Sign in to the app once first.");
    } else {
      console.table(users);
    }
  } else {
    const user = await db.user.update({
      where: { clerkUserId },
      data: { role: "ADMIN" },
      select: {
        id: true,
        clerkUserId: true,
        email: true,
        name: true,
        role: true,
      },
    });
    console.log("Promoted to ADMIN:");
    console.table([user]);
  }
} catch (e) {
  if (e.code === "P2025") {
    console.error(`No user found with clerkUserId "${clerkUserId}".`);
    console.error(
      "Sign in to the app once first, then run: node make-admin.mjs --list",
    );
  } else {
    console.error("FAILED:", e.message);
  }
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
