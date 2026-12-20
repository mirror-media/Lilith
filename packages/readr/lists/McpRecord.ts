import { list } from '@keystone-6/core'
import { json, text, timestamp } from '@keystone-6/core/fields'

/** Private protocol storage. No token or consent record is exposed by GraphQL. */
export default list({
  fields: {
    key: text({ isIndexed: 'unique', validation: { isRequired: true } }),
    kind: text({ isIndexed: true, validation: { isRequired: true } }),
    payload: json({ defaultValue: {} }),
    expiresAt: timestamp({ isIndexed: true, validation: { isRequired: true } }),
    usedAt: timestamp(),
  },
  access: { operation: () => false },
  graphql: { omit: true },
  ui: { isHidden: true },
})
