-- CreateTable
CREATE TABLE "social_handoff" (
    "id" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "returnTo" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "consumedIp" TEXT,
    "consumedUserAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "social_handoff_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "social_handoff_codeHash_key" ON "social_handoff"("codeHash");

-- CreateIndex
CREATE INDEX "social_handoff_organizationId_createdAt_idx" ON "social_handoff"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "social_handoff_expiresAt_idx" ON "social_handoff"("expiresAt");
