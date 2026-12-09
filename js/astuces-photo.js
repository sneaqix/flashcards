// Onglet Astuces : photos (bucket privé « astuces-photos », tools/supabase-astuces.sql).
// Compressées dans le navigateur avant l'envoi (~200 Ko), lues avec le jeton du compte puis gardées en mémoire.
import { state } from './ui.js?v=20261209205633';

export const PHOTO_BUCKET = 'astuces-photos';
const TARGET = 200 * 1024;  // taille visée
const MAX_SIDE = 1600;      // côté le plus long, en pixels
const QUALITIES = [0.8, 0.7, 0.6, 0.5];

// Image décodée, orientation de l'appareil photo respectée.
async function decode(file) {
  if (window.createImageBitmap) {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch (e) { /* repli ci-dessous */ }
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Image illisible (format non pris en charge par ce navigateur ?).')); };
    img.src = url;
  });
}
const toJpeg = (canvas, q) => new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', q));

// JPEG d'au plus ~200 Ko : qualité 0,8 puis de moins en moins, puis image plus petite si besoin.
export async function compressPhoto(file) {
  if (!file || !/^image\//.test(file.type || 'image/')) throw new Error('Choisis une image.');
  const img = await decode(file);
  const w0 = img.width, h0 = img.height;
  if (!w0 || !h0) throw new Error('Image illisible.');
  let side = Math.min(MAX_SIDE, Math.max(w0, h0));
  let smallest = null;
  for (let pass = 0; pass < 6; pass++) {
    const scale = side / Math.max(w0, h0);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w0 * scale));
    canvas.height = Math.max(1, Math.round(h0 * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff'; // fond blanc pour les images transparentes
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    for (const q of QUALITIES) {
      const blob = await toJpeg(canvas, q);
      if (!blob) continue;
      if (!smallest || blob.size < smallest.size) smallest = blob;
      if (blob.size <= TARGET) { if (img.close) img.close(); return blob; }
    }
    side = Math.round(side * 0.75);
  }
  if (img.close) img.close();
  if (!smallest) throw new Error('Impossible de compresser cette image.');
  return smallest;
}

// ---------- Adresses locales (blob:) des photos déjà lues ou envoyées pendant cette visite ----------
const urls = new Map(); // chemin -> URL blob:

export function localUrl(blob) {
  return URL.createObjectURL(blob);
}
export async function photoUrl(path) {
  if (!path) return null;
  if (urls.has(path)) return urls.get(path);
  const blob = await state.gh.getObject(PHOTO_BUCKET, path);
  const url = URL.createObjectURL(blob);
  urls.set(path, url);
  return url;
}

// Envoie la photo d'une astuce ; renvoie son chemin dans le bucket (<uid>/<astuce>-<aléatoire>.jpg).
export async function uploadPhoto(astuceId, blob) {
  const path = state.gh.userId + '/' + astuceId + '-' + Math.random().toString(36).slice(2, 8) + '.jpg';
  await state.gh.putObject(PHOTO_BUCKET, path, blob);
  urls.set(path, URL.createObjectURL(blob));
  return path;
}

// Supprime le fichier d'une photo. Un échec n'est que noté : la photo n'est plus référencée de toute façon.
export async function deletePhotoFile(path) {
  if (!path) return;
  try {
    await state.gh.deleteObject(PHOTO_BUCKET, path);
  } catch (e) {
    console.warn('Photo non supprimée du stockage', path, e);
  }
  if (urls.has(path)) { URL.revokeObjectURL(urls.get(path)); urls.delete(path); }
}
