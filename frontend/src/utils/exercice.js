// Exercice de l'entreprise (début/fin d'année fiscale enregistrés dans
// Paramètres) : la période par défaut des rapports suit l'exercice de
// l'entreprise, pas l'année civile en cours. Cap, 1er janv. 2027 :
// exercice 2026, rapports ouverts sur 2027, bilan déséquilibré.
export function exerciceEntreprise(entreprise) {
  const debut = String(entreprise?.debutAnneeFiscale || '').slice(0, 10);
  const fin = String(entreprise?.finAnneeFiscale || '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(debut) && /^\d{4}-\d{2}-\d{2}$/.test(fin) && debut <= fin) {
    return { dateDebut: debut, dateFin: fin, annee: Number(debut.slice(0, 4)) };
  }
  return null;
}

