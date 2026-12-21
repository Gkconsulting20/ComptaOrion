const GENERIC_INVOICE_WORDS = new Set([
  'achat', 'achats', 'client', 'clients', 'date', 'devis', 'directe', 'duplicata',
  'fournisseur', 'fournisseurs', 'ht', 'numero', 'originale', 'piece', 'proforma',
  'reference', 'ref', 'total', 'ttc', 'tva', 'vente', 'ventes'
]);

const FRENCH_MONTHS = {
  janvier: 1,
  fevrier: 2,
  mars: 3,
  avril: 4,
  mai: 5,
  juin: 6,
  juillet: 7,
  aout: 8,
  septembre: 9,
  octobre: 10,
  novembre: 11,
  decembre: 12
};

function fold(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’‘]/g, "'")
    .toLowerCase();
}

function cleanLine(value) {
  return String(value || '')
    .replace(/[\u00a0\u202f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseLocalizedAmount(value) {
  const raw = cleanLine(value)
    .replace(/['’]/g, ' ')
    .replace(/[Oo]/g, '0')
    .replace(/[Il|]/g, '1');
  const match = raw.match(/-?\d[\d\s.,]*/);
  if (!match) return null;

  let number = match[0].replace(/\s/g, '').replace(/[.,]+$/, '');
  const lastComma = number.lastIndexOf(',');
  const lastDot = number.lastIndexOf('.');
  const decimalPosition = Math.max(lastComma, lastDot);

  if (lastComma >= 0 && lastDot >= 0) {
    const decimalDigits = number.length - decimalPosition - 1;
    number = decimalDigits > 0 && decimalDigits <= 2
      ? `${number.slice(0, decimalPosition).replace(/[.,]/g, '')}.${number.slice(decimalPosition + 1)}`
      : number.replace(/[.,]/g, '');
  } else if (decimalPosition >= 0) {
    const decimalDigits = number.length - decimalPosition - 1;
    if (decimalDigits === 0 || decimalDigits === 3) {
      number = number.replace(/[.,]/g, '');
    } else {
      number = `${number.slice(0, decimalPosition).replace(/[.,]/g, '')}.${number.slice(decimalPosition + 1)}`;
    }
  }

  const parsed = Number(number);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 100) / 100 : null;
}

function removeDatesAndRates(value) {
  return fold(value)
    .replace(/\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/g, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    .replace(/\b\d{1,2}\s+(?:janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre)\s+\d{4}\b/g, ' ');
}

function amountCandidates(segment, line) {
  const source = removeDatesAndRates(segment);
  const foldedLine = fold(line);
  const hasPhoneOrAccountContext = /\b(?:tel|telephone|portable|mobile|whatsapp|compte|iban|rib|nif|rccm)\b/.test(foldedLine);
  const candidates = [];

  // Les lettres O, l et I sont fréquemment confondues avec 0 et 1 par l’OCR.
  // On ne les normalise que dans un segment déjà identifié comme un montant.
  const numericSource = source.replace(/(?<![a-z])[0-9oil][0-9oil\s.,']*(?![a-z])/g, (token) => (
    /\d/.test(token) ? token.replace(/o/g, '0').replace(/[il]/g, '1') : token
  ));

  for (const match of numericSource.matchAll(/-?\d(?:[\d\s.,']*\d)?/g)) {
    const raw = match[0].trim();
    const suffix = numericSource.slice(match.index + match[0].length);
    const prefix = numericSource.slice(Math.max(0, match.index - 18), match.index);
    if (/^\s*%/.test(suffix)) continue;
    if (/\b(?:taux|pourcentage)\s*(?:de\s*)?$/.test(prefix)) continue;
    if (/(?:\+|00)\s*$/.test(prefix)) continue;

    const digits = raw.replace(/\D/g, '');
    if (!digits) continue;
    // Un numéro de téléphone ou de compte collé ne doit pas devenir un total.
    // Un montant séparé par espaces/points/virgules reste accepté.
    if (hasPhoneOrAccountContext && /^\d{8,}$/.test(raw)) continue;
    if (/^\d{4}$/.test(raw) && Number(raw) >= 1900 && Number(raw) <= 2100 && /\b(?:annee|exercice)\b/.test(foldedLine)) continue;

    const amount = parseLocalizedAmount(raw);
    if (amount !== null) candidates.push(amount);
  }

  return candidates;
}

const AMOUNT_LABELS = {
  montantHT: [
    /\b(?:total|montant|sous[-\s]?total|base|net)\s+(?:h\.?\s?t\.?|hors\s+taxes?)\b/,
    /\b(?:h\.?\s?t\.?|hors\s+taxes?)\s*(?:[:=-]|$)/,
    /\btotal\s+hors\s+taxes?\b/
  ],
  montantTVA: [
    /\b(?:montant|total)\s+(?:de\s+la\s+|de\s+)?t\.?\s?v\.?\s?a\.?\b/,
    /\bt\.?\s?v\.?\s?a\.?\s*(?:a\s+payer|due|collectee|deductible)?\s*(?:\(\s*\d+(?:[.,]\d+)?\s*%\s*\))?\s*(?=[:=-]|\d)/,
    /\btaxe\s+sur\s+la\s+valeur\s+ajoutee\b/
  ],
  montantTTC: [
    /\b(?:total|montant|net)\s+(?:t\.?\s?t\.?\s?c\.?|toutes\s+taxes\s+comprises)\b/,
    /\b(?:net|montant|total|reste)\s+a\s+payer\b/,
    /\btotal\s+(?:general|facture|du|a\s+regler)\b/,
    /\btotal\s*(?:[:=-])\s*(?=\d)/,
    /\bt\.?\s?t\.?\s?c\.?\s*(?:[:=-]|$)/
  ]
};

function collectLabeledAmounts(lines, field) {
  const found = [];
  const patterns = AMOUNT_LABELS[field];

  lines.forEach((line, index) => {
    const folded = fold(line);
    // Une ligne HT ou TVA ne doit jamais alimenter le TTC par le mot « total »,
    // et inversement.
    if (field === 'montantTTC' && /\b(?:h\.?\s?t\.?|hors\s+taxes?|t\.?\s?v\.?\s?a\.?)\b/.test(folded)
      && !/\b(?:t\.?\s?t\.?\s?c\.?|toutes\s+taxes\s+comprises|a\s+payer)\b/.test(folded)) return;
    if (field === 'montantHT' && /\bt\.?\s?t\.?\s?c\.?\b/.test(folded)) return;
    if (field === 'montantTVA' && /\b(?:h\.?\s?t\.?|t\.?\s?t\.?\s?c\.?)\b/.test(folded)
      && !/\bt\.?\s?v\.?\s?a\.?\b/.test(folded)) return;

    let labelEnd = -1;
    for (const pattern of patterns) {
      const match = pattern.exec(folded);
      if (match) {
        labelEnd = Math.max(labelEnd, match.index + match[0].length);
      }
    }
    if (labelEnd < 0) return;

    let candidates = amountCandidates(folded.slice(labelEnd), line);
    if (!candidates.length && lines[index + 1]) {
      const next = lines[index + 1];
      const foldedNext = fold(next);
      const nextIsAnotherField = /\b(?:date|echeance|facture|reference|tel|telephone|compte|iban|rib|total|montant|sous[-\s]?total|tva|ht|ttc)\b/.test(foldedNext);
      if (!nextIsAnotherField) candidates = amountCandidates(next, next);
    }

    if (candidates.length) {
      // Sur une ligne « TVA 18 % : 18 000 », le taux est déjà exclu et le
      // dernier candidat est le montant. Même logique pour les totaux suivis
      // d’une quantité ou d’un taux entre parenthèses.
      found.push({ amount: candidates.at(-1), line: index });
    }
  });

  return found;
}

function uniqueCandidates(candidates) {
  const byAmount = new Map();
  for (const candidate of candidates) {
    const previous = byAmount.get(candidate.amount);
    if (!previous || candidate.line > previous.line) byAmount.set(candidate.amount, candidate);
  }
  return [...byAmount.values()];
}

function chooseAmounts(lines) {
  const htCandidates = uniqueCandidates(collectLabeledAmounts(lines, 'montantHT'));
  const tvaCandidates = uniqueCandidates(collectLabeledAmounts(lines, 'montantTVA'));
  const ttcCandidates = uniqueCandidates(collectLabeledAmounts(lines, 'montantTTC'));

  // Plusieurs lignes de TVA (taux différents) peuvent devoir être additionnées.
  // Cette somme n’est retenue que si elle rend HT + TVA = TTC cohérent.
  if (tvaCandidates.length > 1) {
    const sum = Math.round(tvaCandidates.reduce((total, item) => total + item.amount, 0) * 100) / 100;
    if (!tvaCandidates.some((item) => item.amount === sum)) {
      tvaCandidates.push({ amount: sum, line: Math.max(...tvaCandidates.map((item) => item.line)), summed: true });
    }
  }

  let coherent = null;
  for (const ht of htCandidates) {
    for (const tva of tvaCandidates) {
      for (const ttc of ttcCandidates) {
        if (Math.abs(ht.amount + tva.amount - ttc.amount) > 1) continue;
        const score = ht.line + tva.line + ttc.line - (tva.summed ? 0.5 : 0);
        if (!coherent || score > coherent.score) coherent = { ht, tva, ttc, score };
      }
    }
  }
  if (coherent) {
    return {
      montantHT: coherent.ht.amount,
      montantTVA: coherent.tva.amount,
      montantTTC: coherent.ttc.amount
    };
  }

  const last = (candidates) => candidates.length
    ? [...candidates].sort((a, b) => a.line - b.line).at(-1).amount
    : null;
  return {
    montantHT: last(htCandidates),
    montantTVA: last(tvaCandidates.filter((item) => !item.summed)),
    montantTTC: last(ttcCandidates)
  };
}

function validIsoDate(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return '';
  const iso = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const date = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : '';
}

function extractDateFromText(value) {
  const folded = fold(value);
  let match = folded.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (match) return validIsoDate(match[1], match[2], match[3]);

  match = folded.match(/\b(\d{1,2})[./-](\d{1,2})[./-](\d{4}|\d{2})\b/);
  if (match) {
    const year = match[3].length === 2 ? 2000 + Number(match[3]) : match[3];
    return validIsoDate(year, match[2], match[1]);
  }

  match = folded.match(/\b(\d{1,2})(?:er)?\s+(janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre)\s+(\d{4})\b/);
  if (match) return validIsoDate(match[3], FRENCH_MONTHS[match[2]], match[1]);

  return '';
}

function chooseInvoiceDate(lines) {
  const invoiceDateLines = lines.filter((line) => {
    const folded = fold(line);
    return /\b(?:date\s+(?:de\s+la\s+)?facture|date\s+d[' ]emission|emise?\s+le|facture\s+du|date)\b/.test(folded)
      && !/\b(?:echeance|paiement|livraison|commande|reception)\b/.test(folded);
  });

  for (const line of invoiceDateLines) {
    const date = extractDateFromText(line);
    if (date) return date;
  }
  // Une date explicitement libellée mais invalide ne doit pas être remplacée
  // silencieusement par une date d’échéance ou une autre date du document.
  if (invoiceDateLines.length) return '';

  for (const line of lines) {
    if (/\b(?:echeance|paiement|livraison|commande|reception)\b/.test(fold(line))) continue;
    const date = extractDateFromText(line);
    if (date) return date;
  }
  return '';
}

function cleanInvoiceNumber(value) {
  const candidate = cleanLine(value)
    .replace(/^[#:\-. ]+/, '')
    .split(/\s+(?:date|du|le|echeance|montant|total)\b/i)[0]
    .replace(/[.,;:]+$/, '')
    .trim();
  if (!candidate || candidate.length < 3 || candidate.length > 60) return '';
  if (extractDateFromText(candidate) && /^[\d./-]+$/.test(candidate)) return '';
  const words = fold(candidate).split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length || words.every((word) => GENERIC_INVOICE_WORDS.has(word))) return '';
  if (GENERIC_INVOICE_WORDS.has(words[0]) && words.length === 1) return '';
  // Un libellé explicite peut porter un numéro alphabétique, mais un simple
  // nom de fournisseur après « Facture » n’est pas un numéro.
  if (!/\d/.test(candidate) && !/[-/_]/.test(candidate)) return '';
  return candidate.replace(/\s+/g, '');
}

function chooseInvoiceNumber(lines) {
  const explicitPatterns = [
    /\bfacture\s+fournisseur\s*(?:n[°ºo]\.?|num[eé]ro|num\.?|#)\s*[:#.\-]?\s*(.+)$/i,
    /\bfacture\s*(?:n[°ºo]\.?|num[eé]ro|num\.?|#)\s*[:#.\-]?\s*(.+)$/i,
    /\b(?:n[°ºo]\.?|num[eé]ro|num\.?)\s*(?:de\s+)?(?:la\s+)?facture\s*[:#.\-]?\s*(.+)$/i,
    /\b(?:r[eé]f[eé]rence|r[eé]f\.?)\s*(?:de\s+la\s+|de\s+)?facture\s*[:#.\-]?\s*(.+)$/i,
    /\bpi[eè]ce\s*(?:n[°ºo]\.?|num[eé]ro|num\.?|#)\s*[:#.\-]?\s*(.+)$/i,
    /\b(?:r[eé]f[eé]rence|r[eé]f\.?)\s*[:#.\-]\s*(.+)$/i,
    /\binvoice\s*(?:no\.?|number|#)\s*[:#.\-]?\s*(.+)$/i
  ];

  for (const pattern of explicitPatterns) {
    for (const line of lines) {
      const match = line.match(pattern);
      if (!match) continue;
      // Le numéro est normalement le premier groupe de jetons. On conserve
      // les formes « FAC 2026 001 » sans avaler le reste de la ligne.
      const firstTokens = match[1].trim().split(/\s+/).slice(0, 3).join(' ');
      const number = cleanInvoiceNumber(firstTokens);
      if (number) return number;
    }
  }

  // Forme courte « Facture FAC-2026-001 » : acceptée seulement si le jeton
  // ressemble à un code. « FACTURE FOURNISSEUR » est donc rejeté.
  for (const line of lines) {
    const match = line.match(/^\s*facture\s*[:\-]?\s+([A-Za-z0-9][A-Za-z0-9/_-]{2,})\s*$/i);
    if (!match) continue;
    const number = cleanInvoiceNumber(match[1]);
    if (number && /\d/.test(number)) return number;
  }
  return '';
}

function buildWarnings(result) {
  const warnings = [];
  const labels = {
    numeroFactureFournisseur: 'Numéro de facture non reconnu : saisissez-le manuellement.',
    dateFacture: 'Date de facture non reconnue : vérifiez-la manuellement.',
    montantHT: 'Montant HT non reconnu : vérifiez-le manuellement.',
    montantTVA: 'Montant de TVA non reconnu : vérifiez-le manuellement.',
    montantTTC: 'Montant TTC non reconnu : vérifiez-le manuellement.'
  };

  for (const [field, message] of Object.entries(labels)) {
    if (result[field] === '' || result[field] === null || result[field] === undefined) {
      warnings.push({ code: 'champ_non_reconnu', champ: field, message });
    }
  }

  if (result.montantHT !== null && result.montantTVA !== null && result.montantTTC !== null) {
    const expected = Math.round((result.montantHT + result.montantTVA) * 100) / 100;
    if (Math.abs(expected - result.montantTTC) > 1) {
      warnings.push({
        code: 'totaux_incoherents',
        champ: 'montantTTC',
        message: `Totaux incohérents : HT + TVA = ${expected.toLocaleString('fr-FR')} XOF, mais le TTC lu est ${result.montantTTC.toLocaleString('fr-FR')} XOF. Vérifiez les trois montants.`
      });
    }
  }
  return warnings;
}

export function parseSupplierInvoiceText(text) {
  const sourceText = String(text || '');
  const lines = sourceText.split(/\r?\n/).map(cleanLine).filter(Boolean);
  const amounts = chooseAmounts(lines);
  const result = {
    numeroFactureFournisseur: chooseInvoiceNumber(lines),
    dateFacture: chooseInvoiceDate(lines),
    ...amounts,
    texteReconnu: sourceText
  };
  return { ...result, avertissements: buildWarnings(result) };
}

export function supplierInvoiceOcrScore(result) {
  if (!result) return -1;
  let score = 0;
  if (result.numeroFactureFournisseur) score += 2;
  if (result.dateFacture) score += 2;
  if (result.montantHT !== null && result.montantHT !== undefined) score += 2;
  if (result.montantTVA !== null && result.montantTVA !== undefined) score += 2;
  if (result.montantTTC !== null && result.montantTTC !== undefined) score += 2;
  if (result.montantHT !== null && result.montantTVA !== null && result.montantTTC !== null
    && Math.abs(result.montantHT + result.montantTVA - result.montantTTC) <= 1) score += 3;
  return score;
}
