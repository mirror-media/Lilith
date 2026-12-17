import type { ListConfig } from '@keystone-6/core'
import { relationship, timestamp } from '@keystone-6/core/fields'
import type {
  BaseFields,
  BaseItem,
  BaseListTypeInfo,
  ListHooks,
  MaybePromise,
} from '@keystone-6/core/types'

type ResolveInputHook = ListHooks<BaseListTypeInfo>['resolveInput']
type AfterOperationHook = ListHooks<BaseListTypeInfo>['afterOperation']
type AfterOperationArgs = Parameters<NonNullable<AfterOperationHook>>[0]

/**
  add additional fields and hooks into existed list.
  hooks: fill data into fields after save .
*/
export function addTrackingFields(
  list: ListConfig<BaseListTypeInfo, BaseFields<BaseListTypeInfo>>
) {
  // list's original hooks came from list
  const originalResolveInput = list.hooks?.resolveInput
  const originalAfterOperation = list.hooks?.afterOperation

  // custom hooks.resolveInput
  const newResolveInput: ResolveInputHook = ({
    resolvedData,
    item,
    context,
    operation,
  }) => {
    // fill additional fields with corresponding data
    fillAtTrackingField(resolvedData, item)

    const currentUserId = parseInt(context.session?.itemId)
    if (!currentUserId) {
      // Writes without a session must not choose who created or updated the
      // item, so drop any client supplied value (connect, disconnect, ...).
      delete resolvedData['createdBy']
      delete resolvedData['updatedBy']
      return resolvedData
    }

    fillByTrackingField(currentUserId, resolvedData, item, operation)
    return resolvedData
  }

  // add additional fields
  list.fields.createdAt = timestamp({
    label: '建立時間',
    ui: {
      createView: { fieldMode: 'hidden' },
      itemView: { fieldMode: 'read' },
    },
  })
  list.fields.updatedAt = timestamp({
    label: '更新時間',
    ui: {
      createView: { fieldMode: 'hidden' },
      itemView: { fieldMode: 'read' },
    },
  })
  list.fields.createdBy = relationship({
    label: '建立者',
    ref: 'User',
    ui: {
      createView: { fieldMode: 'hidden' },
      itemView: { fieldMode: 'read' },
    },
  })
  list.fields.updatedBy = relationship({
    label: '更新者',
    ref: 'User',
    ui: {
      createView: { fieldMode: 'hidden' },
      itemView: { fieldMode: 'read' },
    },
  })

  // add custom hooks
  // combine the original hook and the custom one
  list.hooks = {
    ...list.hooks,
    resolveInput: combineResolveInputHooks(
      originalResolveInput,
      newResolveInput
    ),
    afterOperation: async (args: AfterOperationArgs) => {
      logWriteAudit(args)
      if (typeof originalAfterOperation === 'function') {
        await originalAfterOperation(args)
      }
    },
  }

  return list
}
/**
 * combine resolveInput functions
 */
function combineResolveInputHooks<T extends ResolveInputHook>(...hooks: T[]) {
  // params is came from hooks : resolvedData, item...etc
  return async (params: Parameters<NonNullable<T>>[0]) => {
    const { resolvedData } = params

    return hooks.reduce(
      async (promiseData: MaybePromise<typeof resolvedData>, hook) => {
        const data = await promiseData

        if (typeof hook === 'function') {
          return hook({ ...params, resolvedData: data })
        } else {
          return data
        }
      },
      resolvedData
    )
  }
}

/**
 * Fill relationship's connect data (userId) into field,
 * if it's in create mode, put data into 'createdBy' field;
 * if it's in update mode, then put data into 'updatedBy' field.
 */
function fillByTrackingField(
  currentUserId: number,
  resolvedData: Record<string, unknown>,
  _item: BaseItem | undefined,
  operation: string
) {
  const relationshipData = { connect: { id: currentUserId } }

  // Note:
  // Although we'll put relationshipData into fields named "createdBy"/"updatedBy",
  // after saved data into db,
  // keystone 6 will do some 'magic-and-weird' process,
  // and then change field name to "created_byId"/"updated_byId"
  // (we can find that via console.log(item))
  // (that process won't affect field view in admin-ui)

  // so if we want to check byTracking's value,
  // we need to use key name "created_byId"/"updated_byId" instead of "createdBy"/"updatedBy"

  switch (operation) {
    case 'create':
      if (currentUserId) {
        resolvedData['createdBy'] = relationshipData
      }
      break

    case 'update':
      resolvedData['updatedBy'] = relationshipData
      break

    default:
      break
  }
}

/**
 * Fill Date object into field,
 * if it's in create mode, put created time into 'createdAt' field;
 * if it's in update mode, then put updated time into 'updatedAt' field.
 */
function fillAtTrackingField(
  resolvedData: Record<string, unknown>,
  item: BaseItem | undefined
) {
  if (item && item['createdAt']) {
    // update mode
    resolvedData['updatedAt'] = new Date()
  } else {
    // create mode
    const now = new Date()
    resolvedData['createdAt'] = now
    resolvedData['updatedAt'] = now
  }
}

type AuditFile = { field: string; filename: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Stored filenames of the file / image fields being written.
 * file field: { filename, filesize }; image field: { id, extension, ... },
 * stored as `${id}.${extension}`.
 */
function filesFromResolvedData(resolvedData: Record<string, unknown>) {
  const files: AuditFile[] = []
  for (const [field, value] of Object.entries(resolvedData)) {
    if (!isRecord(value)) continue
    if (typeof value.filename === 'string' && 'filesize' in value) {
      files.push({ field, filename: value.filename })
    } else if (
      typeof value.id === 'string' &&
      typeof value.extension === 'string' &&
      'width' in value
    ) {
      files.push({ field, filename: `${value.id}.${value.extension}` })
    }
  }
  return files
}

/**
 * Stored filenames of the file / image fields of a deleted item, read from
 * the database columns `<field>_filename` and `<field>_id` + `<field>_extension`.
 */
function filesFromStoredItem(item: Record<string, unknown>) {
  const files: AuditFile[] = []
  for (const [key, value] of Object.entries(item)) {
    if (typeof value !== 'string') continue
    if (key.endsWith('_filename')) {
      const field = key.slice(0, -'_filename'.length)
      if (`${field}_filesize` in item) files.push({ field, filename: value })
    } else if (key.endsWith('_extension')) {
      const field = key.slice(0, -'_extension'.length)
      const id = item[`${field}_id`]
      if (typeof id === 'string' && `${field}_width` in item) {
        files.push({ field, filename: `${id}.${value}` })
      }
    }
  }
  return files
}

/**
 * One single-line JSON entry per create / update / delete made with a
 * session: who (session user id) wrote which item, and the stored filenames
 * of any file written or removed. Never logs content, request bodies or
 * headers. Logging must never break the write, so errors are swallowed.
 */
function logWriteAudit(args: AfterOperationArgs) {
  try {
    const { listKey, operation, context, item, originalItem } = args
    const userId = context.session?.itemId
    if (!userId) return

    const target = (operation === 'delete' ? originalItem : item) as
      | Record<string, unknown>
      | undefined
    const files =
      operation === 'delete'
        ? isRecord(originalItem)
          ? filesFromStoredItem(originalItem)
          : []
        : isRecord(args.resolvedData)
        ? filesFromResolvedData(args.resolvedData)
        : []

    console.log(
      JSON.stringify({
        severity: 'INFO',
        message: '[write-audit]',
        type: 'write-audit',
        listKey,
        operation,
        itemId: target?.id != null ? String(target.id) : null,
        userId: String(userId),
        ...(files.length ? { files } : {}),
      })
    )
  } catch {
    // ignore: an audit line must never fail the write
  }
}
