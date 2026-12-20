-- CreateTable
CREATE TABLE "McpClient" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL DEFAULT '',
    "clientId" TEXT NOT NULL DEFAULT '',
    "redirectUris" JSONB DEFAULT '[]',
    "allowedScopes" JSONB DEFAULT '["readr.posts.read"]',
    "isActive" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "McpClient_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpRecord" (
    "id" SERIAL NOT NULL,
    "key" TEXT NOT NULL DEFAULT '',
    "kind" TEXT NOT NULL DEFAULT '',
    "payload" JSONB DEFAULT '{}',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),

    CONSTRAINT "McpRecord_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "McpClient_clientId_key" ON "McpClient"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX "McpRecord_key_key" ON "McpRecord"("key");

-- CreateIndex
CREATE INDEX "McpRecord_kind_idx" ON "McpRecord"("kind");

-- CreateIndex
CREATE INDEX "McpRecord_expiresAt_idx" ON "McpRecord"("expiresAt");

