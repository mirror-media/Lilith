// Run as a Cloud Run Job using the CMS database connection. No public cleanup endpoint.
const { PrismaClient } = require('@prisma/client')
const prisma = new PrismaClient()
async function main() {
  const result = await prisma.mcpRecord.deleteMany({
    where: { expiresAt: { lt: new Date() } },
  })
  console.log(JSON.stringify({ deleted: result.count }))
}
main()
  .catch(() => {
    console.error('MCP cleanup failed')
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
