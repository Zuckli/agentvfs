import { z } from 'zod';
import {
  VfsError,
  type AccessContext,
  type VfsNodeMeta,
  type VirtualFileSystem,
} from '@agentvfs/core';
import { formatToolError } from './errors.js';

export type VfsToolName =
  | 'LS'
  | 'Read'
  | 'Write'
  | 'Edit'
  | 'MultiEdit'
  | 'Glob'
  | 'Grep'
  | 'Promote';

export interface VfsToolExecutionMeta {
  signal?: AbortSignal;
}

export interface VfsToolDefinition<TInput = Record<string, unknown>> {
  readonly name: VfsToolName;
  readonly description: string;
  readonly inputSchema: z.ZodType<TInput>;
  readonly jsonSchema: Record<string, unknown>;
  readonly permission: 'read' | 'write';
  execute(rawInput: unknown, meta?: VfsToolExecutionMeta): Promise<Record<string, unknown>>;
}

export type ContextResolver = () => AccessContext | Promise<AccessContext>;

export interface CreateVfsToolsetOptions {
  /** Optional whitelist of tool names (e.g. ['LS', 'Read', 'Glob', 'Grep'] for read-only agents). */
  includeTools?: readonly VfsToolName[];
  /** Optional blacklist of tool names. */
  excludeTools?: readonly VfsToolName[];
  /** Optional transform for inline image reads (e.g., resizing or emitting model-specific image_ref). */
  imageTransform?: (input: {
    meta: VfsNodeMeta;
    bytes: Uint8Array;
  }) => Promise<Record<string, unknown>>;
  /** When true, rethrow VfsError instead of returning structured `{ ok: false, error }`. Defaults to false. */
  throwOnError?: boolean;
  /** Optional scratch mount prefix mentioned in tool descriptions (defaults to ".session"). */
  scratchPrefix?: string;
}

const LOCATOR_HINT =
  'Pass exactly one of file_path (workspace-relative POSIX path without leading "/") or file_id (stable ID returned by LS/Read/Glob).';
const ETAG_HINT =
  'To create a new file, pass JSON null ("etag": null). To overwrite an existing file, Read it first and pass the exact returned etag string.';

function serializeMeta(meta: VfsNodeMeta): Record<string, unknown> {
  return {
    logicalPath: meta.logicalPath,
    name: meta.name,
    fileId: meta.stableId,
    kind: meta.kind,
    ...(meta.size !== undefined ? { bytes: meta.size } : {}),
    ...(meta.etag !== undefined ? { etag: meta.etag } : {}),
    ...(meta.mimeType !== undefined ? { mimeType: meta.mimeType } : {}),
    ...(meta.modifiedAt !== undefined ? { modifiedAt: meta.modifiedAt } : {}),
    readonly: meta.readonly,
    hidden: meta.hidden,
    mountId: meta.mountId,
    ...(meta.layerId !== undefined ? { layerId: meta.layerId } : {}),
    ...(meta.scopeTag !== undefined ? { scopeTag: meta.scopeTag } : {}),
  };
}

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-7' }) as Record<string, unknown>;
}

export function createVfsToolset(
  vfs: VirtualFileSystem,
  resolveContext: ContextResolver,
  options: CreateVfsToolsetOptions = {},
): VfsToolDefinition[] {
  const scratchPrefix = options.scratchPrefix ?? '.session';
  const throwOnError = options.throwOnError ?? false;

  const wrap = <TInput>(
    name: VfsToolName,
    permission: 'read' | 'write',
    description: string,
    schema: z.ZodType<TInput>,
    handler: (input: TInput, ctx: AccessContext, meta?: VfsToolExecutionMeta) => Promise<Record<string, unknown>>,
  ): VfsToolDefinition<TInput> => ({
    name,
    permission,
    description,
    inputSchema: schema,
    jsonSchema: toJsonSchema(schema),
    async execute(rawInput: unknown, meta?: VfsToolExecutionMeta): Promise<Record<string, unknown>> {
      try {
        const parsed = schema.safeParse(rawInput ?? {});
        if (!parsed.success) {
          const issues = parsed.error.issues
            .slice(0, 4)
            .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
            .join('; ');
          throw new VfsError('VFS_INVALID_PATH', `Invalid arguments for ${name}: ${issues}`, {
            hint: name === 'Write' ? `${LOCATOR_HINT} ${ETAG_HINT}` : LOCATOR_HINT,
          });
        }
        const ctx = await resolveContext();
        return await handler(parsed.data, ctx, meta);
      } catch (error) {
        if (throwOnError) throw error;
        return formatToolError(error) as unknown as Record<string, unknown>;
      }
    },
  });

  const lsSchema = z
    .object({
      path: z
        .string()
        .optional()
        .describe(
          `Relative directory path. Omit for the workspace root; pass "${scratchPrefix}" to inspect hidden session scratch files.`,
        ),
      limit: z.number().int().min(1).max(1000).optional(),
      cursor: z.string().optional(),
    })
    .strict();

  const readSchema = z
    .object({
      file_path: z.string().min(1).optional().describe(LOCATOR_HINT),
      file_id: z.string().min(1).optional().describe(LOCATOR_HINT),
      offset: z.number().int().min(1).optional().describe('1-based starting line number.'),
      limit: z.number().int().min(1).max(10000).optional().describe('Maximum lines to return.'),
      metadata_only: z
        .boolean()
        .optional()
        .describe('Return only file metadata and current etag without file contents.'),
      if_version: z
        .string()
        .min(1)
        .optional()
        .describe('Pass the previously read etag to get kind="unchanged" if unmodified.'),
    })
    .strict();

  const writeSchema = z
    .object({
      file_path: z.string().min(1).optional().describe(LOCATOR_HINT),
      file_id: z.string().min(1).optional().describe(LOCATOR_HINT),
      content: z.string().describe('Full UTF-8 text content to write.'),
      etag: z.string().min(1).nullable().describe(ETAG_HINT),
    })
    .strict();

  const editSchema = z
    .object({
      file_path: z.string().min(1).optional().describe(LOCATOR_HINT),
      file_id: z.string().min(1).optional().describe(LOCATOR_HINT),
      etag: z.string().min(1).describe('Exact current etag obtained from Read.'),
      old_string: z.string().min(1).describe('Exact substring to replace.'),
      new_string: z.string().describe('Replacement substring.'),
      replace_all: z.boolean().optional().describe('Replace all occurrences when true.'),
    })
    .strict();

  const multiEditSchema = z
    .object({
      file_path: z.string().min(1).optional().describe(LOCATOR_HINT),
      file_id: z.string().min(1).optional().describe(LOCATOR_HINT),
      etag: z.string().min(1).describe('Exact current etag obtained from Read.'),
      edits: z
        .array(
          z
            .object({
              old_string: z.string().min(1),
              new_string: z.string(),
              replace_all: z.boolean().optional(),
            })
            .strict(),
        )
        .min(1)
        .max(100),
    })
    .strict();

  const globSchema = z
    .object({
      pattern: z.string().min(1).describe('POSIX glob pattern such as "**/*.md" or "src/*.ts".'),
      path: z
        .string()
        .optional()
        .describe(`Optional relative root directory (pass "${scratchPrefix}" to search scratch).`),
      limit: z.number().int().min(1).max(1000).optional(),
      cursor: z.string().optional(),
    })
    .strict();

  const grepSchema = z
    .object({
      pattern: z.string().min(1).describe('Regular expression pattern to search for.'),
      path: z.string().optional().describe('Optional relative directory root to narrow search.'),
      glob: z.string().optional().describe('Optional filename glob filter (e.g. "*.ts").'),
      case_sensitive: z.boolean().optional().describe('Defaults to true.'),
      limit: z.number().int().min(1).max(1000).optional(),
      cursor: z.string().optional(),
    })
    .strict();

  const promoteSchema = z
    .object({
      source_path: z
        .string()
        .min(1)
        .optional()
        .describe(`Source logical path (e.g. "${scratchPrefix}/report.pdf" or private draft).`),
      source_file_id: z.string().min(1).optional().describe('Stable fileId of the source file.'),
      target_path: z
        .string()
        .min(1)
        .describe('Destination logical path in a non-hidden mount/layer.'),
      target_layer_id: z
        .string()
        .min(1)
        .optional()
        .describe('Optional target overlay layer id (e.g. "shared" or "private").'),
      expected_target_etag: z
        .string()
        .min(1)
        .nullable()
        .optional()
        .describe('Pass null for create-only (default), or the target etag to overwrite via CAS.'),
      delete_source: z
        .boolean()
        .optional()
        .describe('Delete the source file after promotion if its etag has not changed.'),
    })
    .strict();

  const allTools: VfsToolDefinition[] = [
    wrap(
      'LS',
      'read',
      `List accessible files and directories in the unified VFS. Omit path for the workspace root. Hidden scratch mounts (such as "${scratchPrefix}") are omitted from root listings and visible when passed explicitly.`,
      lsSchema,
      async (input, ctx) => {
        const res = await vfs.list(ctx, input.path, {
          limit: input.limit,
          cursor: input.cursor,
        });
        return {
          ok: true,
          entries: res.entries.map(serializeMeta),
          has_more: res.hasMore,
          next_cursor: res.nextCursor,
        };
      },
    ) as VfsToolDefinition,
    wrap(
      'Read',
      'read',
      `Read a file from the unified VFS by file_path or file_id, returning its current etag and stable fileId. ${LOCATOR_HINT} Supports 1-based line pagination, metadata_only, and if_version conditional reads.`,
      readSchema,
      async (input, ctx) => {
        const res = await vfs.readText(
          ctx,
          { filePath: input.file_path, fileId: input.file_id },
          {
            offset: input.offset,
            limit: input.limit,
            metadataOnly: input.metadata_only,
            ifVersion: input.if_version,
          },
        );
        const base = { ok: true, ...serializeMeta(res.meta), kind: res.kind };
        if (res.kind === 'unchanged' || res.kind === 'metadata') {
          return base;
        }
        if (res.kind === 'binary') {
          return {
            ...base,
            message: 'Binary file. Inspect via sandbox execution or Promote to publish.',
          };
        }
        if (res.kind === 'image' && res.bytes) {
          if (options.imageTransform) {
            return {
              ...base,
              ...(await options.imageTransform({ meta: res.meta, bytes: res.bytes })),
            };
          }
          return {
            ...base,
            image: {
              mimeType: res.meta.mimeType ?? 'application/octet-stream',
              data: Buffer.from(res.bytes).toString('base64'),
            },
          };
        }
        return {
          ...base,
          content: res.content ?? '',
          offset: res.offset,
          limit: res.limit,
          totalLines: res.totalLines,
          nextOffset: res.nextOffset,
          truncated: res.truncated,
        };
      },
    ) as VfsToolDefinition,
    wrap(
      'Write',
      'write',
      `Create or replace a UTF-8 text file in the unified VFS. ${LOCATOR_HINT} ${ETAG_HINT} Use "${scratchPrefix}/..." for temporary intermediate files.`,
      writeSchema,
      async (input, ctx) => {
        const res = await vfs.writeText(
          ctx,
          { filePath: input.file_path, fileId: input.file_id },
          input.content,
          { expectedEtag: input.etag },
        );
        return {
          ok: true,
          ...serializeMeta(res.meta),
          created: res.created,
        };
      },
    ) as VfsToolDefinition,
    wrap(
      'Edit',
      'write',
      `Replace an exact substring inside an existing UTF-8 text file using optimistic locking. ${LOCATOR_HINT} Read the file first and supply its exact etag.`,
      editSchema,
      async (input, ctx) => {
        const res = await vfs.editText(
          ctx,
          { filePath: input.file_path, fileId: input.file_id },
          {
            expectedEtag: input.etag,
            edits: [
              {
                oldString: input.old_string,
                newString: input.new_string,
                replaceAll: input.replace_all,
              },
            ],
          },
        );
        return {
          ok: true,
          ...serializeMeta(res.meta),
          appliedEdits: res.appliedEdits,
        };
      },
    ) as VfsToolDefinition,
    wrap(
      'MultiEdit',
      'write',
      `Apply multiple exact text replacements atomically under a single etag CAS check. ${LOCATOR_HINT}`,
      multiEditSchema,
      async (input, ctx) => {
        const res = await vfs.editText(
          ctx,
          { filePath: input.file_path, fileId: input.file_id },
          {
            expectedEtag: input.etag,
            edits: input.edits.map((item) => ({
              oldString: item.old_string,
              newString: item.new_string,
              replaceAll: item.replace_all,
            })),
          },
        );
        return {
          ok: true,
          ...serializeMeta(res.meta),
          appliedEdits: res.appliedEdits,
        };
      },
    ) as VfsToolDefinition,
    wrap(
      'Glob',
      'read',
      `Find accessible files matching a POSIX glob pattern. Hidden scratch mounts (like "${scratchPrefix}") are skipped unless path or pattern addresses them explicitly.`,
      globSchema,
      async (input, ctx) => {
        const res = await vfs.glob(ctx, input.pattern, {
          path: input.path,
          limit: input.limit,
          cursor: input.cursor,
        });
        return {
          ok: true,
          matches: res.matches.map(serializeMeta),
          has_more: res.hasMore,
          next_cursor: res.nextCursor,
        };
      },
    ) as VfsToolDefinition,
    wrap(
      'Grep',
      'read',
      'Search UTF-8 text files by regular expression with bounded byte budgets and automatic binary skipping.',
      grepSchema,
      async (input, ctx) => {
        const res = await vfs.grep(ctx, input.pattern, {
          path: input.path,
          glob: input.glob,
          caseSensitive: input.case_sensitive,
          limit: input.limit,
          cursor: input.cursor,
        });
        return {
          ok: true,
          matches: res.matches,
          skipped: res.skipped,
          scannedBytes: res.scannedBytes,
          has_more: res.hasMore,
          next_cursor: res.nextCursor,
        };
      },
    ) as VfsToolDefinition,
    wrap(
      'Promote',
      'write',
      `Explicitly promote a text or binary file (e.g. from "${scratchPrefix}/..." or private drafts) into a target workspace path/layer such as "shared" with CAS validation.`,
      promoteSchema,
      async (input, ctx) => {
        const receipt = await vfs.promote(ctx, {
          sourcePath: input.source_path,
          sourceFileId: input.source_file_id,
          targetPath: input.target_path,
          targetLayerId: input.target_layer_id,
          expectedTargetEtag: input.expected_target_etag,
          deleteSource: input.delete_source,
        });
        return {
          ok: true,
          source: serializeMeta(receipt.source),
          target: serializeMeta(receipt.target),
          created: receipt.created,
          sourceDeleted: receipt.sourceDeleted,
        };
      },
    ) as VfsToolDefinition,
  ];

  const includeSet = options.includeTools ? new Set(options.includeTools) : null;
  const excludeSet = options.excludeTools ? new Set(options.excludeTools) : null;

  return allTools.filter((tool) => {
    if (includeSet && !includeSet.has(tool.name)) return false;
    if (excludeSet && excludeSet.has(tool.name)) return false;
    return true;
  });
}
