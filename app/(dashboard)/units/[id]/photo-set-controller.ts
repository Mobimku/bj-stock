export const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export const MAX_PHOTO_BYTES = 5_242_880;
export type PhotoType = (typeof PHOTO_TYPES)[number];
export type ControllerResponse = { readonly ok: boolean; readonly status: number; readonly body?: { readonly error?: string; readonly cleanupPending?: boolean; readonly pending?: boolean } };
export type PhotoControllerDeps = { readonly request: (input: { readonly method: string; readonly body: Record<string, unknown> }) => Promise<ControllerResponse> };

export function validatePhoto(file: { readonly type: string; readonly size: number }): string | null {
  return PHOTO_TYPES.includes(file.type as PhotoType) && file.size <= MAX_PHOTO_BYTES ? null : "Foto harus JPG, PNG, atau WebP dan maksimal 5 MB.";
}

export async function createPhotoSet(deps: PhotoControllerDeps): Promise<ControllerResponse> {
  return deps.request({ method: "POST", body: {} });
}

export async function selectPhotoSet(deps: PhotoControllerDeps, setId: string): Promise<ControllerResponse> {
  return deps.request({ method: "PUT", body: { action: "select", setId } });
}

export async function clearPhotoSelection(deps: PhotoControllerDeps): Promise<ControllerResponse> {
  return deps.request({ method: "PUT", body: { action: "clear" } });
}

export async function deletePhotoSet(deps: PhotoControllerDeps, setId: string): Promise<ControllerResponse> {
  return deps.request({ method: "DELETE", body: { setId } });
}

export async function retryCleanup(deps: PhotoControllerDeps, setId: string): Promise<ControllerResponse> {
  return deps.request({ method: "POST", body: { action: "cleanup", setId } });
}

export async function uploadPhoto(deps: PhotoControllerDeps, input: { readonly setId: string; readonly position: number; readonly file: { readonly type: PhotoType; readonly size: number }; readonly replace: boolean }): Promise<ControllerResponse> {
  const error = validatePhoto(input.file);
  if (error) return { ok: false, status: 400, body: { error } };
  return deps.request({ method: "PUT", body: { ...(input.replace ? { action: "replace" } : {}), setId: input.setId, position: input.position, contentType: input.file.type, byteSize: input.file.size } });
}
