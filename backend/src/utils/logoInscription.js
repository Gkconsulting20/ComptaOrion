// logoInscription.js — logo optionnel à la création du compte
// (Cap, 16 déc. 2026). Le navigateur envoie une data URL ; le serveur
// valide le type réel (signature PNG/JPEG, jamais le type déclaré) et
// la taille. Toute erreur est NON bloquante pour l'inscription :
// l'appelant ignore un logo invalide et le compte est créé quand même,
// le logo restant modifiable ensuite dans Paramètres.

export const LOGO_INSCRIPTION_MAX_OCTETS = 2 * 1024 * 1024; // 2 Mo

/**
 * Décode et valide une data URL de logo.
 * Retourne { buffer, extension, contentType } ou null si absent/invalide.
 */
export function decoderLogoDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl) return null;
  const match = dataUrl.match(/^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return null;
  // Borne avant décodage : base64 ≈ 4/3 de la taille binaire.
  if (match[2].length > Math.ceil(LOGO_INSCRIPTION_MAX_OCTETS * 4 / 3) + 4) return null;
  let buffer;
  try {
    buffer = Buffer.from(match[2], 'base64');
  } catch {
    return null;
  }
  if (!buffer.length || buffer.length > LOGO_INSCRIPTION_MAX_OCTETS) return null;
  const estPng = buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const estJpeg = buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255;
  if (match[1] === 'png' && estPng) return { buffer, extension: 'png', contentType: 'image/png' };
  if (match[1] === 'jpeg' && estJpeg) return { buffer, extension: 'jpg', contentType: 'image/jpeg' };
  return null;
}
