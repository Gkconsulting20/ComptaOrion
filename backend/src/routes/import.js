import express from 'express';
import multer from 'multer';
import { db } from '../db.js';
import { 
  importBatches, importRecords, importMappingTemplates,
  clients, fournisseurs, comptesComptables, produits, journaux, ecritures,
  lignesEcritures, mouvementsStock, valorisationsStock, stockParEntrepot,
  entrepots, factures, facturesAchat, factureItems, factureAchatItems, employes,
  congesEmployes, parametresPaie
} from '../schema.js';
import { eq, and, desc, sql } from 'drizzle-orm';
import { logAudit, extractAuditInfo } from '../utils/auditLogger.js';
import { formatClientNumberFromId } from '../services/clientIdentity.js';
import { formatSupplierNumberFromId } from '../services/supplierIdentity.js';
import { parseCSV, parseExcel, parseIIF, parseLocalizedNumber } from '../services/dataImportParsers.js';
import { getPlanCapabilities } from '../services/planEntitlements.js';
import { MIGRATION_ENTITY_TYPES, isMigrationEntity, prepareMigration } from '../services/sageMigration.js';
import { ajusterStockEntrepot } from '../services/stockMovement.js';
import { creerComptesTresorerieOuverture } from '../services/tresorerieOuverture.js';
import { EMPLOYES_IMPORT_COLUMNS, validerLigneEmploye, CONGES_REPRISE_MOTIF } from '../services/employesImport.js';
import { leaveBalance } from '../services/paieService.js';

const router = express.Router();

const upload = multer({ 
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }
});

const SUPPORTED_SOURCES = [
  { id: 'quickbooks', name: 'QuickBooks', formats: ['csv', 'xlsx', 'iif'] },
  { id: 'sage100', name: 'Sage 100', formats: ['csv', 'xlsx'] },
  { id: 'excel', name: 'Excel / CSV Générique', formats: ['csv', 'xlsx'] }
];

const ENTITY_TYPES = [
  { id: 'clients', name: 'Clients', champsRequis: ['nom'], champsOptionnels: ['codeAuxiliaire', 'email', 'telephone', 'adresse', 'ville', 'pays'] },
  { id: 'fournisseurs', name: 'Fournisseurs', champsRequis: ['raisonSociale'], champsOptionnels: ['codeAuxiliaire', 'email', 'telephone', 'adresse', 'ville', 'pays'] },
  { id: 'plan_comptable', name: 'Plan Comptable', champsRequis: ['numeroCompte', 'libelle'], champsOptionnels: ['typeCompte', 'classe'] },
  { id: 'produits', name: 'Produits/Services', champsRequis: ['nom'], champsOptionnels: ['description', 'prixVente', 'prixAchat', 'coutMoyen', 'reference', 'uniteMesure', 'poidsParUnite', 'unitePoids'] },
  { id: 'employes', name: 'Employés / Paie', champsRequis: ['matricule', 'nom', 'salaireBase'], champsOptionnels: EMPLOYES_IMPORT_COLUMNS.filter((c) => !['matricule', 'nom', 'salaireBase'].includes(c)) },
  ...MIGRATION_ENTITY_TYPES
];
const AUDIT_TABLE_BY_ENTITY = {
  clients: 'clients',
  fournisseurs: 'fournisseurs',
  plan_comptable: 'comptes_comptables',
  produits: 'produits',
  ecritures_journal: 'ecritures',
  balance_ouverture: 'ecritures',
  stock_initial: 'mouvements_stock',
  factures_ouvertes: 'factures',
  employes: 'employes',
};

function inferAccountType(accountNumber, accountClass) {
  if (accountClass === 1) return 'capitaux';
  if ([2, 3, 5].includes(accountClass)) return 'actif';
  if (accountClass === 4) {
    if (/^40/.test(accountNumber)) return 'passif';
    if (/^41/.test(accountNumber)) return 'actif';
    throw new Error('Pour un compte de classe 4, indiquez son type (actif ou passif) dans le fichier.');
  }
  if (accountClass === 6 || accountClass === 8) return 'charge';
  if (accountClass === 7) return 'produit';
  return 'passif';
}

function normalizeAccountType(value, accountNumber, accountClass) {
  const aliases = {
    actif: 'actif',
    asset: 'actif',
    passif: 'passif',
    liability: 'passif',
    produit: 'produit',
    revenue: 'produit',
    charge: 'charge',
    expense: 'charge',
    capitaux: 'capitaux',
    equity: 'capitaux',
  };
  if (!value) return inferAccountType(accountNumber, accountClass);
  const normalized = aliases[String(value).trim().toLocaleLowerCase()];
  if (!normalized) throw new Error(`Type de compte non reconnu : « ${value} »`);
  return normalized;
}


const parseJsonField = value => typeof value === 'string' ? JSON.parse(value) : (value || {});
async function loadMigrationContext(executor, entrepriseId) {
  const accounts = await executor.select().from(comptesComptables).where(eq(comptesComptables.entrepriseId, entrepriseId));
  const [journals, productRows, clientRows, supplierRows, entryRows, clientInvoices, supplierInvoices, warehouseRows] = await Promise.all([
    executor.select().from(journaux).where(eq(journaux.entrepriseId, entrepriseId)),
    executor.select().from(produits).where(eq(produits.entrepriseId, entrepriseId)),
    executor.select().from(clients).where(eq(clients.entrepriseId, entrepriseId)),
    executor.select().from(fournisseurs).where(eq(fournisseurs.entrepriseId, entrepriseId)),
    executor.select({ numeroPiece: ecritures.numeroPiece, dateEcriture: ecritures.dateEcriture, journalCode: journaux.code })
      .from(ecritures).innerJoin(journaux, eq(ecritures.journalId, journaux.id))
      .where(eq(ecritures.entrepriseId, entrepriseId)),
    executor.select({ numeroFacture: factures.numeroFacture }).from(factures).where(eq(factures.entrepriseId, entrepriseId)),
    executor.select({ numeroFacture: facturesAchat.numeroFacture, numeroFactureFournisseur: facturesAchat.numeroFactureFournisseur }).from(facturesAchat).where(eq(facturesAchat.entrepriseId, entrepriseId)),
    executor.select().from(entrepots).where(eq(entrepots.entrepriseId, entrepriseId)),
  ]);
  const dateOnly = value => value instanceof Date ? value.toISOString().slice(0,10) : String(value || '').slice(0,10);
  return {
    accountsByNumber: new Map(accounts.map(a => [String(a.numero), a])),
    journalsByCode: new Map(journals.map(j => [String(j.code).toUpperCase(), j])),
    products: productRows, clients: clientRows, suppliers: supplierRows, warehouses: warehouseRows,
    existingEntryKeys: new Set(entryRows.map(e => `${String(e.journalCode).toUpperCase()}|${dateOnly(e.dateEcriture)}|${e.numeroPiece}`)),
    existingClientInvoiceNumbers: new Set(clientInvoices.map(f => f.numeroFacture).filter(Boolean)),
    existingSupplierInvoiceNumbers: new Set(supplierInvoices.flatMap(f => [f.numeroFacture, f.numeroFactureFournisseur]).filter(Boolean)),
  };
}
function transformedRecords(records, mapping) {
  return records.map(record => {
    const transformed = {};
    for (const [source, destination] of Object.entries(mapping)) {
      if (destination && record.donneesOriginales[source] !== undefined) transformed[destination] = record.donneesOriginales[source];
    }
    return { ...record, transformed };
  });
}
async function ensureAccount(tx, entrepriseId, account, cache) {
  if (cache.has(account.numero)) return cache.get(account.numero);
  if (account.existingId) { cache.set(account.numero, account.existingId); return account.existingId; }
  const classe = Number(String(account.numero)[0]) || 4;
  const [created] = await tx.insert(comptesComptables).values({
    entrepriseId, numero: account.numero, nom: account.nom, type: account.type,
    categorie: classe >= 6 ? 'résultat' : 'bilan',
  }).returning();
  cache.set(account.numero, created.id);
  return created.id;
}
async function ensureJournal(tx, entrepriseId, code, nom, cache) {
  const key = String(code).toUpperCase();
  if (cache.has(key)) return cache.get(key);
  const [existing] = await tx.select().from(journaux).where(and(eq(journaux.entrepriseId, entrepriseId), eq(journaux.code, key))).limit(1);
  if (existing) { cache.set(key, existing.id); return existing.id; }
  const [created] = await tx.insert(journaux).values({ entrepriseId, code: key, nom: nom || key, type: key === 'AN' ? 'OD' : 'OD', actif: true }).returning();
  cache.set(key, created.id);
  return created.id;
}

router.get('/sources', (req, res) => {
  res.json({ success: true, data: SUPPORTED_SOURCES });
});

router.get('/entity-types', (req, res) => {
  res.json({ success: true, data: ENTITY_TYPES });
});

router.get('/batches', async (req, res) => {
  try {
    const batches = await db.select()
      .from(importBatches)
      .where(eq(importBatches.entrepriseId, req.entrepriseId))
      .orderBy(desc(importBatches.createdAt))
      .limit(50);
    
    res.json({ success: true, data: batches });
  } catch (error) {
    console.error('Erreur GET /api/import/batches:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'Aucun fichier fourni' });
    }
    
    const { sourceLogiciel, typeEntite } = req.body;
    
    if (!sourceLogiciel || !typeEntite) {
      return res.status(400).json({ success: false, error: 'Source et type d\'entité requis' });
    }

    const source = SUPPORTED_SOURCES.find(item => item.id === sourceLogiciel);
    if (!source) {
      return res.status(400).json({ success: false, error: 'Logiciel source non supporté' });
    }
    if (!ENTITY_TYPES.some(item => item.id === typeEntite)) {
      return res.status(400).json({ success: false, error: 'Ce type de données n’est pas encore pris en charge par l’import' });
    }
    
    const fileName = req.file.originalname;
    const ext = fileName.split('.').pop().toLowerCase();
    if (!source.formats.includes(ext) || ext === 'xls') {
      return res.status(400).json({
        success: false,
        error: 'Format non pris en charge pour cette source. Utilisez CSV ou XLSX; les anciens fichiers XLS doivent être convertis en XLSX.'
      });
    }
    
    let parsed;
    try {
      if (ext === 'csv') {
        const delimiter = req.body.delimiter || undefined;
        parsed = parseCSV(req.file.buffer, delimiter);
      } else if (ext === 'xlsx') {
        parsed = await parseExcel(req.file.buffer);
      } else if (ext === 'iif') {
        parsed = parseIIF(req.file.buffer, typeEntite);
      }
    } catch (parseError) {
      return res.status(400).json({ success: false, error: parseError.message });
    }
    
    if (parsed.rows.length === 0) {
      return res.status(400).json({ success: false, error: 'Le fichier est vide ou n\'a pas pu être lu' });
    }
    
    const auditInfo = extractAuditInfo(req);
    const batch = await db.transaction(async tx => {
      const [createdBatch] = await tx.insert(importBatches).values({
        entrepriseId: req.entrepriseId,
        userId: req.userId,
        sourceLogiciel,
        formatFichier: ext,
        nomFichier: fileName,
        tailleFichier: req.file.size,
        typeEntite,
        nombreLignesTotal: parsed.rows.length,
        statut: 'brouillon'
      }).returning();

      const chunkSize = 250;
      for (let start = 0; start < parsed.rows.length; start += chunkSize) {
        await tx.insert(importRecords).values(parsed.rows.slice(start, start + chunkSize).map(row => ({
          batchId: createdBatch.id,
          ligneFichier: row.ligne,
          donneesOriginales: row.data,
          statut: 'en_attente'
        })));
      }

      await logAudit({
        ...auditInfo,
        action: 'IMPORT_UPLOAD',
        table: 'import_batches',
        recordId: createdBatch.id,
        newValues: { sourceLogiciel, typeEntite, nomFichier: fileName, lignes: parsed.rows.length },
        executor: tx,
        required: true
      });
      return createdBatch;
    });
    
    res.json({ 
      success: true, 
      data: {
        batchId: batch.id,
        headers: parsed.headers,
        previewRows: parsed.rows.slice(0, 10),
        totalRows: parsed.rows.length,
        allSections: parsed.allSections
      }
    });
  } catch (error) {
    console.error('Erreur POST /api/import/upload:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/batches/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    const [batch] = await db.select()
      .from(importBatches)
      .where(and(
        eq(importBatches.id, parseInt(id)),
        eq(importBatches.entrepriseId, req.entrepriseId)
      ));
    
    if (!batch) {
      return res.status(404).json({ success: false, error: 'Import non trouvé' });
    }
    
    const records = await db.select()
      .from(importRecords)
      .where(eq(importRecords.batchId, parseInt(id)))
      .orderBy(importRecords.ligneFichier);
    
    const headers = records.length > 0 ? Object.keys(records[0].donneesOriginales) : [];
    
    res.json({ 
      success: true, 
      data: { 
        batch, 
        records: records.slice(0, 100),
        totalRecords: records.length,
        headers
      }
    });
  } catch (error) {
    console.error('Erreur GET /api/import/batches/:id:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/batches/:id/mapping', async (req, res) => {
  try {
    const { id } = req.params;
    const { mappingColonnes, optionsImport } = req.body;
    
    const [batch] = await db.select()
      .from(importBatches)
      .where(and(
        eq(importBatches.id, parseInt(id)),
        eq(importBatches.entrepriseId, req.entrepriseId)
      ));
    
    if (!batch) {
      return res.status(404).json({ success: false, error: 'Import non trouvé' });
    }
    
    await db.update(importBatches)
      .set({ 
        mappingColonnes: JSON.stringify(mappingColonnes),
        optionsImport: JSON.stringify(optionsImport || {}),
        updatedAt: new Date()
      })
      .where(eq(importBatches.id, parseInt(id)));
    
    res.json({ success: true, message: 'Mapping enregistré' });
  } catch (error) {
    console.error('Erreur POST /api/import/batches/:id/mapping:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/batches/:id/validate', async (req, res) => {
  try {
    const { id } = req.params;
    
    const [batch] = await db.select()
      .from(importBatches)
      .where(and(
        eq(importBatches.id, parseInt(id)),
        eq(importBatches.entrepriseId, req.entrepriseId)
      ));
    
    if (!batch) {
      return res.status(404).json({ success: false, error: 'Import non trouvé' });
    }
    
    if (!batch.mappingColonnes) {
      return res.status(400).json({ success: false, error: 'Le mapping des colonnes doit être configuré avant la validation' });
    }
    
    const mapping = typeof batch.mappingColonnes === 'string' 
      ? JSON.parse(batch.mappingColonnes) 
      : batch.mappingColonnes;
    
    const entityType = ENTITY_TYPES.find(e => e.id === batch.typeEntite);
    const champsRequis = entityType?.champsRequis || [];
    
    const records = await db.select()
      .from(importRecords)
      .where(eq(importRecords.batchId, parseInt(id)));

    if (isMigrationEntity(batch.typeEntite)) {
      const options = parseJsonField(batch.optionsImport);
      const context = await loadMigrationContext(db, req.entrepriseId);
      const prepared = prepareMigration(batch.typeEntite, transformedRecords(records, mapping), context, options);
      for (const item of prepared.rows) {
        await db.update(importRecords).set({
          donneesTransformees: JSON.stringify(item.normalized),
          erreursValidation: item.errors.length ? JSON.stringify(item.errors) : null,
          estValide: item.errors.length === 0,
          statut: item.errors.length === 0 ? 'valide' : 'erreur',
        }).where(eq(importRecords.id, item.record.id));
      }
      await db.update(importBatches).set({
        nombreLignesValides: prepared.summary.valides,
        nombreLignesErreurs: prepared.summary.erreurs,
        statut: 'validation', updatedAt: new Date(),
      }).where(eq(importBatches.id, parseInt(id)));
      return res.json({ success: true, data: {
        valides: prepared.summary.valides, erreurs: prepared.summary.erreurs, total: records.length,
        migration: prepared.summary,
        erreursDetail: prepared.rows.filter(r => r.errors.length).slice(0, 100).map(r => ({ ligne: r.record.ligneFichier, erreurs: r.errors })),
        toutOuRien: true,
      }});
    }
    
    let valides = 0;
    let erreurs = 0;
    const seenImportKeys = new Set();
    let existingImportKeys = new Set();
    if (batch.typeEntite === 'plan_comptable') {
      const rows = await db.select({ numero: comptesComptables.numero }).from(comptesComptables)
        .where(eq(comptesComptables.entrepriseId, req.entrepriseId));
      existingImportKeys = new Set(rows.map((row) => String(row.numero).trim()));
    } else if (batch.typeEntite === 'employes') {
      const rows = await db.select({ matricule: employes.matricule }).from(employes)
        .where(eq(employes.entrepriseId, req.entrepriseId));
      existingImportKeys = new Set(rows.map((row) => String(row.matricule || '').trim()).filter(Boolean));
    } else if (batch.typeEntite === 'clients' || batch.typeEntite === 'fournisseurs') {
      const table = batch.typeEntite === 'clients' ? clients : fournisseurs;
      const rows = await db.select({ codeAuxiliaire: table.codeAuxiliaire }).from(table)
        .where(eq(table.entrepriseId, req.entrepriseId));
      existingImportKeys = new Set(rows.map((row) => String(row.codeAuxiliaire || '').trim()).filter(Boolean));
    }
    
    for (const record of records) {
      const donnees = record.donneesOriginales;
      const donneesTransformees = {};
      const erreursValidation = [];
      
      for (const [colonneSource, champDest] of Object.entries(mapping)) {
        if (champDest && donnees[colonneSource] !== undefined) {
          donneesTransformees[champDest] = donnees[colonneSource];
        }
      }
      
      for (const champ of champsRequis) {
        if (donneesTransformees[champ] === undefined ||
            donneesTransformees[champ] === null ||
            String(donneesTransformees[champ]).trim() === '') {
          erreursValidation.push({ champ, message: `Le champ "${champ}" est requis` });
        }
      }

      if (donneesTransformees.email &&
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(donneesTransformees.email).trim())) {
        erreursValidation.push({ champ: 'email', message: 'Adresse e-mail invalide' });
      }

      if (batch.typeEntite === 'produits') {
        for (const champ of ['prixVente', 'prixAchat', 'coutMoyen', 'poidsParUnite']) {
          if (donneesTransformees[champ] === undefined || String(donneesTransformees[champ]).trim() === '') continue;
          try {
            const valeur = parseLocalizedNumber(donneesTransformees[champ]);
            if (valeur < 0 || (champ === 'poidsParUnite' && valeur === 0)) {
              throw new Error(champ === 'poidsParUnite' ? 'Le poids par unité doit être supérieur à zéro' : 'Le montant ne peut pas être négatif');
            }
          } catch (error) {
            erreursValidation.push({ champ, message: error.message });
          }
        }
      }

      if (batch.typeEntite === 'clients' || batch.typeEntite === 'fournisseurs') {
        const code = String(donneesTransformees.codeAuxiliaire || '').trim();
        if (code) {
          if (existingImportKeys.has(code)) erreursValidation.push({ champ: 'codeAuxiliaire', message: `Le code tiers « ${code} » existe déjà dans cette entreprise` });
          if (seenImportKeys.has(code)) erreursValidation.push({ champ: 'codeAuxiliaire', message: `Le code tiers « ${code} » est en double dans le fichier` });
          seenImportKeys.add(code);
        }
      }

      if (batch.typeEntite === 'employes') {
        const { erreurs } = validerLigneEmploye(donneesTransformees);
        // matricule/nom/salaireBase requis déjà signalés ci-dessus.
        for (const e of erreurs) {
          if (!erreursValidation.some((x) => x.champ === e.champ)) erreursValidation.push(e);
        }
        const matricule = String(donneesTransformees.matricule || '').trim();
        if (matricule) {
          if (existingImportKeys.has(matricule)) erreursValidation.push({ champ: 'matricule', message: `Le matricule « ${matricule} » existe déjà dans cette entreprise` });
          if (seenImportKeys.has(matricule)) erreursValidation.push({ champ: 'matricule', message: `Le matricule « ${matricule} » est en double dans le fichier` });
          seenImportKeys.add(matricule);
        }
      }

      if (batch.typeEntite === 'plan_comptable') {
        const numero = String(donneesTransformees.numeroCompte || '').trim();
        if (numero) {
          if (existingImportKeys.has(numero)) erreursValidation.push({ champ: 'numeroCompte', message: `Le compte ${numero} existe déjà dans le plan de l’entreprise : retirez cette ligne, le compte existant sera utilisé` });
          if (seenImportKeys.has(numero)) erreursValidation.push({ champ: 'numeroCompte', message: `Le compte ${numero} est en double dans le fichier` });
          seenImportKeys.add(numero);
        }
        try {
          const classe = donneesTransformees.classe
            ? parseLocalizedNumber(donneesTransformees.classe)
            : parseInt(String(donneesTransformees.numeroCompte || '').charAt(0), 10);
          if (!Number.isInteger(classe) || classe < 1 || classe > 9) {
            erreursValidation.push({ champ: 'classe', message: 'La classe comptable doit être un entier de 1 à 9' });
          } else {
            normalizeAccountType(donneesTransformees.typeCompte, donneesTransformees.numeroCompte, classe);
          }
        } catch (error) {
          erreursValidation.push({ champ: 'typeCompte', message: error.message });
        }
      }
      
      const estValide = erreursValidation.length === 0;
      
      await db.update(importRecords)
        .set({
          donneesTransformees: JSON.stringify(donneesTransformees),
          erreursValidation: erreursValidation.length > 0 ? JSON.stringify(erreursValidation) : null,
          estValide,
          statut: estValide ? 'valide' : 'erreur'
        })
        .where(eq(importRecords.id, record.id));
      
      if (estValide) valides++;
      else erreurs++;
    }
    
    await db.update(importBatches)
      .set({
        nombreLignesValides: valides,
        nombreLignesErreurs: erreurs,
        statut: 'validation',
        updatedAt: new Date()
      })
      .where(eq(importBatches.id, parseInt(id)));
    
    res.json({ 
      success: true, 
      data: { valides, erreurs, total: records.length }
    });
  } catch (error) {
    console.error('Erreur POST /api/import/batches/:id/validate:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/batches/:id/commit', async (req, res) => {
  try {
    const { id } = req.params;
    
    const [batch] = await db.select()
      .from(importBatches)
      .where(and(
        eq(importBatches.id, parseInt(id)),
        eq(importBatches.entrepriseId, req.entrepriseId)
      ));
    
    if (!batch) {
      return res.status(404).json({ success: false, error: 'Import non trouvé' });
    }
    
    if (batch.statut !== 'validation') {
      return res.status(400).json({ success: false, error: 'L\'import doit être validé avant le commit' });
    }

    if (isMigrationEntity(batch.typeEntite)) {
      const mapping = parseJsonField(batch.mappingColonnes);
      const options = parseJsonField(batch.optionsImport);
      const auditInfo = extractAuditInfo(req);
      try {
        const result = await db.transaction(async tx => {
          const records = await tx.select().from(importRecords).where(eq(importRecords.batchId, parseInt(id)));
          const context = await loadMigrationContext(tx, req.entrepriseId);
          const prepared = prepareMigration(batch.typeEntite, transformedRecords(records, mapping), context, options);
          if (prepared.summary.erreurs > 0) {
            const error = new Error('Import de migration refusé : corrigez toutes les erreurs, aucun enregistrement partiel n’a été fait.');
            error.status = 400;
            error.details = prepared.rows.filter(r => r.errors.length).slice(0, 100).map(r => ({ ligne: r.record.ligneFichier, erreurs: r.errors }));
            throw error;
          }
          const accountCache = new Map();
          const journalCache = new Map([...context.journalsByCode.entries()].map(([code, j]) => [code, j.id]));
          let createdCount = 0;
          const createdIds = [];

          if (batch.typeEntite === 'ecritures_journal' || batch.typeEntite === 'balance_ouverture') {
            const groups = new Map();
            for (const item of prepared.rows) {
              const n = item.normalized;
              const key = batch.typeEntite === 'balance_ouverture'
                ? `AN|${n.dateBascule}|${n.numeroPiece}`
                : `${n.journalCode}|${n.dateEcriture}|${n.numeroPiece}`;
              if (!groups.has(key)) groups.set(key, []);
              groups.get(key).push(item);
            }
            let groupIndex = 0;
            const lignesOuvertureTresorerie = [];
            for (const items of groups.values()) {
              groupIndex += 1;
              const first = items[0].normalized;
              const journalCode = batch.typeEntite === 'balance_ouverture' ? 'AN' : first.journalCode;
              const journalId = await ensureJournal(tx, req.entrepriseId, journalCode, batch.typeEntite === 'balance_ouverture' ? 'À-nouveaux' : first.journalNom, journalCache);
              const [entry] = await tx.insert(ecritures).values({
                entrepriseId: req.entrepriseId, journalId,
                numeroEcriture: `SAGE-${batch.id}-${groupIndex}`,
                dateEcriture: batch.typeEntite === 'balance_ouverture' ? first.dateBascule : first.dateEcriture,
                numeroPiece: first.numeroPiece,
                libelle: first.libelle, valide: true, userId: req.userId,
              }).returning();
              for (const item of items) {
                const n = item.normalized;
                const compteComptableId = await ensureAccount(tx, req.entrepriseId, n.compte, accountCache);
                await tx.insert(lignesEcritures).values({
                  entrepriseId: req.entrepriseId, ecritureId: entry.id, compteComptableId,
                  debit: n.debit.toFixed(2), credit: n.credit.toFixed(2),
                  libelle: [n.libelle, n.tiersNom || n.tiersCode].filter(Boolean).join(' — '),
                });
                if (batch.typeEntite === 'balance_ouverture') {
                  lignesOuvertureTresorerie.push({
                    compteComptableId, numero: n.compte.numero, nom: n.compte.nom,
                    debit: n.debit, credit: n.credit,
                  });
                }
                await tx.update(importRecords).set({ entiteCreeeId: entry.id, entiteCreeeType: 'ecritures', statut: 'importe' }).where(eq(importRecords.id, item.record.id));
              }
              createdCount += 1; createdIds.push(entry.id);
            }
            if (batch.typeEntite === 'balance_ouverture') {
              // Banque/caisse/mobile money de la balance créés
              // automatiquement, rattachés, solde d'ouverture repris,
              // sans doublon (Cap, 1er janv. 2027).
              await creerComptesTresorerieOuverture(tx, req.entrepriseId, lignesOuvertureTresorerie);
            }
          } else if (batch.typeEntite === 'stock_initial') {
            for (const item of prepared.rows) {
              const n = item.normalized;
              let product;
              if (n.produitId) {
                [product] = await tx.select().from(produits).where(and(eq(produits.id, n.produitId), eq(produits.entrepriseId, req.entrepriseId))).for('update');
              } else {
                [product] = await tx.insert(produits).values({
                  entrepriseId: req.entrepriseId, reference: n.referenceProduit, nom: n.nomProduit,
                  uniteMesure: n.uniteMesure, quantite: '0', prixAchat: n.coutUnitaire.toFixed(2), coutMoyen: n.coutUnitaire.toFixed(2),
                }).returning();
              }
              const oldQty = Number(product.quantite || 0);
              const newQty = oldQty + Number(n.quantite);
              const oldValue = oldQty * Number(product.coutMoyen || product.prixAchat || 0);
              const newCost = newQty > 0 ? (oldValue + n.valeurTotale) / newQty : n.coutUnitaire;
              const [movement] = await tx.insert(mouvementsStock).values({
                entrepriseId: req.entrepriseId, produitId: product.id, entrepotId: n.entrepotId,
                type: 'entree', quantite: Number(n.quantite).toFixed(3), prixUnitaire: n.coutUnitaire.toFixed(2),
                reference: `SAGE-STOCK-${batch.id}-${item.record.ligneFichier}`,
                notes: 'Stock initial migré depuis Sage. Aucune écriture comptable créée ici : la valeur doit déjà figurer dans la balance d’ouverture.',
                userId: req.userId,
              }).returning();
              await tx.insert(valorisationsStock).values({
                entrepriseId: req.entrepriseId, produitId: product.id, mouvementId: movement.id,
                methode: product.valorisationMethod || 'CMP', coutUnitaire: n.coutUnitaire.toFixed(2),
                coutTotal: n.valeurTotale.toFixed(2), quantite: Number(n.quantite).toFixed(3),
              });
              await tx.update(produits).set({
                quantite: newQty.toFixed(3), prixAchat: n.coutUnitaire.toFixed(2), coutMoyen: newCost.toFixed(2), updatedAt: new Date(),
              }).where(and(eq(produits.id, product.id), eq(produits.entrepriseId, req.entrepriseId)));
              await ajusterStockEntrepot(tx, { entrepriseId: req.entrepriseId, produitId: product.id, entrepotId: n.entrepotId, delta: Number(n.quantite) });
              await tx.update(importRecords).set({ entiteCreeeId: movement.id, entiteCreeeType: 'mouvements_stock', statut: 'importe' }).where(eq(importRecords.id, item.record.id));
              createdCount += 1; createdIds.push(movement.id);
            }
          } else if (batch.typeEntite === 'factures_ouvertes') {
            const tiersBalances = new Map();
            const tiersCrees = new Map();
            const normNom = (v) => String(v || '').trim().toLocaleLowerCase('fr').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
            for (const item of prepared.rows) {
              const n = item.normalized;
              const cleTiers = `${n.sens}|${n.tiersCode || normNom(n.tiersNom)}`;
              let tiersId = n.tiersId || tiersCrees.get(cleTiers) || null;
              if (!tiersId && n.sens === 'client') {
                const [created] = await tx.insert(clients).values({ entrepriseId: req.entrepriseId, nom: n.tiersNom, codeAuxiliaire: n.tiersCode || null }).returning();
                const numeroClient = formatClientNumberFromId(created.id);
                await tx.update(clients).set({ numeroClient, codeAuxiliaire: n.tiersCode || numeroClient }).where(eq(clients.id, created.id));
                tiersId = created.id;
                tiersCrees.set(cleTiers, tiersId);
              }
              if (!tiersId && n.sens === 'fournisseur') {
                const [created] = await tx.insert(fournisseurs).values({ entrepriseId: req.entrepriseId, raisonSociale: n.tiersNom, codeAuxiliaire: n.tiersCode || null }).returning();
                const numeroFournisseur = formatSupplierNumberFromId(created.id);
                await tx.update(fournisseurs).set({ numeroFournisseur, codeAuxiliaire: n.tiersCode || numeroFournisseur }).where(eq(fournisseurs.id, created.id));
                tiersId = created.id;
                tiersCrees.set(cleTiers, tiersId);
              }
              const note = 'Facture ouverte migrée depuis Sage. Solde déjà inclus dans la balance d’ouverture : aucune écriture comptable créée lors de cet import.';
              let invoice;
              if (n.sens === 'client') {
                [invoice] = await tx.insert(factures).values({
                  entrepriseId: req.entrepriseId, numeroFacture: n.numeroFacture, clientId: tiersId, statut: 'envoyee',
                  dateFacture: n.dateFacture, dateEcheance: n.dateEcheance, totalHT: n.totalHT.toFixed(2),
                  totalTVA: n.totalTVA.toFixed(2), totalTTC: n.totalTTC.toFixed(2), montantPaye: n.montantPaye.toFixed(2),
                  soldeRestant: n.soldeRestant.toFixed(2), notes: note, userId: req.userId,
                }).returning();
                await tx.insert(factureItems).values({ entrepriseId: req.entrepriseId, factureId: invoice.id, description: `Solde d’ouverture Sage ${n.numeroFacture}`, quantite: '1', prixUnitaire: n.totalHT.toFixed(2), totalLigne: n.totalHT.toFixed(2) });
              } else {
                [invoice] = await tx.insert(facturesAchat).values({
                  entrepriseId: req.entrepriseId, numeroFacture: n.numeroFacture, numeroFactureFournisseur: n.numeroFacture,
                  fournisseurId: tiersId, statut: 'validee', dateFacture: n.dateFacture, dateEcheance: n.dateEcheance,
                  totalHT: n.totalHT.toFixed(2), totalTVA: n.totalTVA.toFixed(2), totalTTC: n.totalTTC.toFixed(2),
                  montantPaye: n.montantPaye.toFixed(2), soldeRestant: n.soldeRestant.toFixed(2), notes: note, userId: req.userId,
                }).returning();
                await tx.insert(factureAchatItems).values({ entrepriseId: req.entrepriseId, factureId: invoice.id, description: `Solde d’ouverture Sage ${n.numeroFacture}`, quantite: '1', prixUnitaire: n.totalHT.toFixed(2), totalLigne: n.totalHT.toFixed(2) });
              }
              const balanceKey = `${n.sens}:${tiersId}`;
              tiersBalances.set(balanceKey, (tiersBalances.get(balanceKey) || 0) + n.soldeRestant);
              await tx.update(importRecords).set({ entiteCreeeId: invoice.id, entiteCreeeType: n.sens === 'client' ? 'factures' : 'factures_achat', statut: 'importe' }).where(eq(importRecords.id, item.record.id));
              createdCount += 1; createdIds.push(invoice.id);
            }
            for (const [key, amount] of tiersBalances) {
              const [sens, id] = key.split(':');
              const table = sens === 'client' ? clients : fournisseurs;
              const [current] = await tx.select({ soldeDu: table.soldeDu }).from(table)
                .where(and(eq(table.id, Number(id)), eq(table.entrepriseId, req.entrepriseId))).limit(1);
              const nouveauSolde = Number(current?.soldeDu || 0) + amount;
              await tx.update(table).set({ soldeDu: nouveauSolde.toFixed(2), updatedAt: new Date() })
                .where(and(eq(table.id, Number(id)), eq(table.entrepriseId, req.entrepriseId)));
            }
          }

          await tx.update(importBatches).set({
            nombreLignesImportees: prepared.rows.length, nombreLignesErreurs: 0,
            statut: 'termine', demarreAt: new Date(), termineAt: new Date(), messageErreur: null,
          }).where(eq(importBatches.id, parseInt(id)));
          await logAudit({
            ...auditInfo, action: 'IMPORT_COMMIT', table: 'import_batches', recordId: parseInt(id),
            newValues: { typeEntite: batch.typeEntite, lignes: prepared.rows.length, creations: createdCount, createdIds, summary: prepared.summary },
            description: `Migration Sage ${batch.typeEntite} atomique`, executor: tx, required: true,
          });
          return { importes: prepared.rows.length, creations: createdCount, erreurs: [], total: prepared.rows.length, migration: prepared.summary };
        });
        return res.json({ success: true, data: result });
      } catch (error) {
        await db.update(importBatches).set({ statut: 'validation', messageErreur: error.message, updatedAt: new Date() }).where(eq(importBatches.id, parseInt(id)));
        return res.status(error.status || 500).json({ success: false, error: error.message, erreursDetail: error.details || [] });
      }
    }
    
    await db.update(importBatches)
      .set({ statut: 'en_cours', demarreAt: new Date() })
      .where(eq(importBatches.id, parseInt(id)));
    
    const records = await db.select()
      .from(importRecords)
      .where(and(
        eq(importRecords.batchId, parseInt(id)),
        eq(importRecords.estValide, true)
      ));
    
    let importes = 0;
    const errors = [];
    const auditInfo = extractAuditInfo(req);
    
    for (const record of records) {
      try {
        const donnees = typeof record.donneesTransformees === 'string'
          ? JSON.parse(record.donneesTransformees)
          : record.donneesTransformees;
        
        const entiteCreee = await db.transaction(async tx => {
          let created;

          switch (batch.typeEntite) {
            case 'clients': {
              [created] = await tx.insert(clients).values({
                entrepriseId: req.entrepriseId,
                numeroClient: null,
                compteComptableId: null,
                nom: donnees.nom,
                codeAuxiliaire: String(donnees.codeAuxiliaire || '').trim() || null,
                email: donnees.email || null,
                telephone: donnees.telephone || null,
                adresse: donnees.adresse || null,
                ville: donnees.ville || null,
                pays: donnees.pays || null
              }).returning();

              const codeAuxiliaire = String(donnees.codeAuxiliaire || '').trim() || formatClientNumberFromId(created.id);
              let numeroClient = codeAuxiliaire;
              let suffix = 0;
              while (suffix <= 100) {
                const [existing] = await tx.select({ id: clients.id })
                  .from(clients)
                  .where(eq(clients.numeroClient, numeroClient))
                  .limit(1);
                if (!existing) break;
                suffix += 1;
                if (suffix > 100) throw new Error('Impossible de générer un numéro client unique.');
                numeroClient = `${codeAuxiliaire}-${suffix}`;
              }

              const [saved] = await tx.update(clients)
                .set({ codeAuxiliaire, numeroClient })
                .where(eq(clients.id, created.id))
                .returning();
              created = saved;
              break;
            }

            case 'fournisseurs': {
              [created] = await tx.insert(fournisseurs).values({
                entrepriseId: req.entrepriseId,
                numeroFournisseur: null,
                compteComptableId: null,
                raisonSociale: donnees.raisonSociale,
                codeAuxiliaire: String(donnees.codeAuxiliaire || '').trim() || null,
                email: donnees.email || null,
                telephone: donnees.telephone || null,
                adresse: donnees.adresse || null,
                ville: donnees.ville || null,
                pays: donnees.pays || null
              }).returning();

              const numeroFournisseur = formatSupplierNumberFromId(created.id);
              const [saved] = await tx.update(fournisseurs)
                .set({ codeAuxiliaire: String(donnees.codeAuxiliaire || '').trim() || numeroFournisseur, numeroFournisseur })
                .where(eq(fournisseurs.id, created.id))
                .returning();
              created = saved;
              break;
            }

            case 'plan_comptable':
              {
                const numero = String(donnees.numeroCompte).trim();
                const classe = donnees.classe
                  ? parseLocalizedNumber(donnees.classe)
                  : parseInt(numero.charAt(0), 10);
              [created] = await tx.insert(comptesComptables).values({
                entrepriseId: req.entrepriseId,
                numero,
                nom: donnees.libelle,
                type: normalizeAccountType(donnees.typeCompte, numero, classe),
                categorie: classe >= 6 ? 'résultat' : 'bilan'
              }).returning();
              break;
              }

            case 'produits':
              {
                const { automaticCosting } = await getPlanCapabilities(tx, req.entrepriseId);
              [created] = await tx.insert(produits).values({
                entrepriseId: req.entrepriseId,
                nom: donnees.nom,
                description: donnees.description || null,
                prixVente: parseLocalizedNumber(donnees.prixVente) ?? 0,
                prixAchat: parseLocalizedNumber(donnees.prixAchat) ?? 0,
                coutMoyen: parseLocalizedNumber(donnees.coutMoyen) ?? parseLocalizedNumber(donnees.prixAchat) ?? 0,
                reference: donnees.reference || null,
                uniteMesure: donnees.uniteMesure || 'pièce',
                poidsParUnite: parseLocalizedNumber(donnees.poidsParUnite),
                unitePoids: donnees.unitePoids || 'kg'
              }).returning();
              break;
              }

            case 'employes': {
              const { erreurs, employe, reprise } = validerLigneEmploye(donnees);
              if (erreurs.length) throw new Error(erreurs.map((e) => e.message).join(' ; '));
              const [existant] = await tx.select({ id: employes.id }).from(employes)
                .where(and(eq(employes.entrepriseId, req.entrepriseId), eq(employes.matricule, employe.matricule)))
                .limit(1);
              if (existant) throw new Error(`Le matricule « ${employe.matricule} » existe déjà dans cette entreprise`);
              // Colonnes de reprise ajoutées sans migration manuelle.
              await tx.execute(sql`ALTER TABLE employes ADD COLUMN IF NOT EXISTS reprise_cumuls jsonb`);
              await tx.execute(sql`ALTER TABLE employes ADD COLUMN IF NOT EXISTS reprise_date date`);
              [created] = await tx.insert(employes).values({
                entrepriseId: req.entrepriseId,
                ...employe,
              }).returning();
              // Solde de congés repris : ligne de congés déjà pris
              // (motif reprise, exclue de l'allocation du mois) pour
              // que le solde reparte juste sans ressaisie.
              let pris = reprise?.congesPrisJours;
              if (reprise?.congesSoldeJours != null && employe.dateEmbauche) {
                const { acquis } = leaveBalance(
                  { dateEmbauche: employe.dateEmbauche }, 0,
                  reprise.dateArreteReprise, {},
                );
                pris = Math.max(0, Math.round((acquis - reprise.congesSoldeJours) * 10) / 10);
              }
              if (pris > 0) {
                await tx.insert(congesEmployes).values({
                  entrepriseId: req.entrepriseId,
                  employeId: created.id,
                  dateDebut: reprise.dateArreteReprise,
                  dateFin: reprise.dateArreteReprise,
                  jours: String(pris),
                  motif: CONGES_REPRISE_MOTIF,
                });
              }
              // Employeur : son n° CNSS vit dans les paramètres paie.
              if (reprise?.employeurNumeroCnss) {
                await tx.insert(parametresPaie).values({
                  entrepriseId: req.entrepriseId, parametres: {},
                  numeroCnss: reprise.employeurNumeroCnss,
                }).onConflictDoUpdate({
                  target: parametresPaie.entrepriseId,
                  set: { numeroCnss: reprise.employeurNumeroCnss, updatedAt: new Date() },
                });
              }
              break;
            }

            default:
              throw new Error(`Type d'entité non supporté: ${batch.typeEntite}`);
          }

          await tx.update(importRecords)
            .set({
              entiteCreeeId: created.id,
              entiteCreeeType: batch.typeEntite,
              statut: 'importe'
            })
            .where(and(
              eq(importRecords.id, record.id),
              eq(importRecords.batchId, parseInt(id, 10))
            ));

          await logAudit({
            ...auditInfo,
            action: 'CREATE',
            table: AUDIT_TABLE_BY_ENTITY[batch.typeEntite],
            recordId: created.id,
            nouvelleValeur: created,
            description: `Import ${batch.typeEntite}: ligne ${record.ligneFichier}`,
            executor: tx,
            required: true
          });

          return created;
        });
        
        importes++;
      } catch (err) {
        const message = /failed query|insert into|params:/i.test(err.message || '')
          ? 'Cette ligne n’a pas pu être importée (doublon probable ou donnée déjà existante). Vérifiez la ligne puis relancez la validation.'
          : err.message;
        errors.push({ ligne: record.ligneFichier, erreur: message });
        await db.update(importRecords)
          .set({ statut: 'erreur', erreursValidation: JSON.stringify([{ message }]) })
          .where(eq(importRecords.id, record.id));
      }
    }
    
    const statut = errors.length === 0 ? 'termine' : (importes > 0 ? 'termine_avec_erreurs' : 'echec');
    
    await db.update(importBatches)
      .set({
        nombreLignesImportees: importes,
        nombreLignesErreurs: batch.nombreLignesErreurs + errors.length,
        statut,
        termineAt: new Date(),
        messageErreur: errors.length > 0 ? `${errors.length} erreurs lors de l'import` : null
      })
      .where(eq(importBatches.id, parseInt(id)));
    
    await logAudit({
      ...extractAuditInfo(req),
      action: 'IMPORT_COMMIT',
      table: 'import_batches',
      recordId: parseInt(id),
      newValues: { importes, erreurs: errors.length, typeEntite: batch.typeEntite }
    });
    
    res.json({ 
      success: true, 
      data: { importes, erreurs: errors, total: records.length }
    });
  } catch (error) {
    console.error('Erreur POST /api/import/batches/:id/commit:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.delete('/batches/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    const [batch] = await db.select({ id: importBatches.id })
      .from(importBatches)
      .where(and(
        eq(importBatches.id, parseInt(id)),
        eq(importBatches.entrepriseId, req.entrepriseId)
      ));
    
    if (!batch) {
      return res.status(404).json({ success: false, error: 'Import non trouvé' });
    }
    
    await db.delete(importRecords)
      .where(eq(importRecords.batchId, parseInt(id)));
    
    await db.delete(importBatches)
      .where(eq(importBatches.id, parseInt(id)));
    
    res.json({ success: true, message: 'Import supprimé' });
  } catch (error) {
    console.error('Erreur DELETE /api/import/batches/:id:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/templates', async (req, res) => {
  try {
    const templates = await db.select()
      .from(importMappingTemplates)
      .where(eq(importMappingTemplates.actif, true))
      .orderBy(desc(importMappingTemplates.estSysteme), desc(importMappingTemplates.createdAt));
    
    res.json({ success: true, data: templates });
  } catch (error) {
    console.error('Erreur GET /api/import/templates:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
