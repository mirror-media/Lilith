import { list } from '@keystone-6/core'
import { checkbox, json, text } from '@keystone-6/core/fields'

const admin = ({ session }: { session?: { data?: { role?: string } } }) =>
  session?.data?.role === 'admin'

export default list({
  fields: {
    name: text({ validation: { isRequired: true } }),
    clientId: text({ isIndexed: 'unique', validation: { isRequired: true } }),
    redirectUris: json({ defaultValue: [] }),
    allowedScopes: json({ defaultValue: ['readr.posts.read'] }),
    isActive: checkbox({ defaultValue: true }),
  },
  access: {
    operation: { query: admin, create: admin, update: admin, delete: admin },
  },
  ui: {
    label: 'MCP 用戶端',
    description: '停用用戶端後，其所有 MCP token 立即失效。',
  },
})
