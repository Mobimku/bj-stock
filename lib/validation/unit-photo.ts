import { z } from "zod";

export const unitPhotoMimeTypes = ["image/jpeg", "image/png", "image/webp"] as const;
export const unitPhotoExtensions = ["jpg", "jpeg", "png", "webp"] as const;

export const photoSetIdSchema = z.uuid();
export const photoPositionSchema = z.number().int().min(1).max(4);
export const photoUploadCountSchema = z.number().int().min(1).max(4);
export const photoMimeTypeSchema = z.enum(unitPhotoMimeTypes);
export const photoExtensionSchema = z.enum(unitPhotoExtensions);
export const photoChecksumSchema = z.string().regex(/^[a-f0-9]{64}$/i).optional();

const storagePathPattern = /^([^/]+)\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/([1-4])-([0-9a-f]{32})\.(jpg|jpeg|png|webp)$/i;

export const unitPhotoStoragePathSchema = z.string().max(500).regex(storagePathPattern);

export const photoUploadIssueSchema = z.strictObject({
  action: z.literal("issue"),
  setId: photoSetIdSchema,
  positions: z.array(photoPositionSchema).min(1).max(4).refine((positions) => new Set(positions).size === positions.length),
  contentType: photoMimeTypeSchema,
  extension: photoExtensionSchema,
});

export const photoCommitSchema = z.strictObject({
  setId: photoSetIdSchema,
  position: photoPositionSchema,
  path: unitPhotoStoragePathSchema,
  contentType: photoMimeTypeSchema,
  byteSize: z.number().int().positive().max(5_242_880),
  checksum: photoChecksumSchema,
});

export const photoSelectionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("select"), setId: photoSetIdSchema }),
  z.strictObject({ action: z.literal("clear") }),
]);

export const photoReplaceSchema = z.strictObject({
  action: z.literal("replace"),
  setId: photoSetIdSchema,
  position: photoPositionSchema,
  path: unitPhotoStoragePathSchema,
  contentType: photoMimeTypeSchema,
  byteSize: z.number().int().positive().max(5_242_880),
  checksum: photoChecksumSchema,
});

export const photoSetDeleteSchema = z.strictObject({ setId: photoSetIdSchema });
export const photoCleanupSchema = z.strictObject({ action: z.literal("cleanup"), setId: photoSetIdSchema });

export function isBoundUnitPhotoPath(input: {
  readonly path: string;
  readonly unitId: string;
  readonly setId: string;
  readonly position: number;
  readonly extension: z.infer<typeof photoExtensionSchema>;
}): boolean {
  const match = storagePathPattern.exec(input.path);
  return match?.[1] === input.unitId && match[2]?.toLowerCase() === input.setId.toLowerCase()
    && Number(match[3]) === input.position && match[5]?.toLowerCase() === input.extension;
}
