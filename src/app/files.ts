import { get, supabase } from './supabase';

export type Kind = 'certificate' | 'client_file';
const bucket = { certificate: 'certificates', client_file: 'client-files' } as const;
const MAX_BYTES = 25 * 1024 * 1024;

const types: Record<string, string> = {
  pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
  webp: 'image/webp', heic: 'image/heic', heif: 'image/heif',
};
export const accept = { certificate: '.pdf', client_file: Object.keys(types).map((e) => `.${e}`).join(',') };

/** Dutch message when a file cannot be uploaded, otherwise null. */
export function fileProblem(file: File, kind: Kind): string | null {
  const ext = file.name.split('.').pop()!.toLowerCase();
  if (kind === 'certificate' ? ext !== 'pdf' : !types[ext])
    return kind === 'certificate' ? 'Een attest moet een pdf zijn.' : 'Kies een pdf of een foto (jpg, png, webp of heic).';
  if (file.size > MAX_BYTES) return 'Dit bestand is groter dan 25 MB.';
  if (file.size === 0) return 'Dit bestand is leeg.';
  return null;
}

/** Uploads a file and registers it. Returns the document id for certificates. */
export async function uploadFile(orderId: string, file: File, kind: Kind): Promise<string | null> {
  const ext = file.name.split('.').pop()!.toLowerCase();
  const storagePath = `${orderId}/${crypto.randomUUID()}.${ext}`;
  const name = file.name.length > 200 ? `${file.name.slice(0, 190)}.${ext}` : file.name;
  const store = supabase.storage.from(bucket[kind]);
  // Phones often leave the type empty, so set it from the extension.
  await get(store.upload(storagePath, file, { contentType: types[ext] }));
  try {
    if (kind === 'certificate')
      return await get(supabase.rpc('add_certificate', { p_order_id: orderId, p_path: storagePath, p_file_name: name }));
    const { error } = await supabase.from('documents').insert({ order_id: orderId, storage_path: storagePath, file_name: name, kind });
    if (error) throw error;
    return null;
  } catch (error) {
    await store.remove([storagePath]); // works for the admin; harmless for customers
    throw error;
  }
}

/** Downloads through a link that is valid for one minute. */
export async function downloadFile(doc: { storage_path: string; file_name: string; kind: Kind }) {
  const { signedUrl } = await get(
    supabase.storage.from(bucket[doc.kind]).createSignedUrl(doc.storage_path, 60, { download: doc.file_name }),
  );
  location.assign(signedUrl);
}
