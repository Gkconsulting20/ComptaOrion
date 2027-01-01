import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareMigration } from '../src/services/sageMigration.js';
import { parseCSV } from '../src/services/dataImportParsers.js';

const accounts = new Map([
  ['4111',{id:1,numero:'4111',nom:'Clients',type:'actif'}],
  ['707',{id:2,numero:'707',nom:'Ventes',type:'produit'}],
  ['443',{id:3,numero:'443',nom:'TVA',type:'passif'}],
  ['521',{id:4,numero:'521',nom:'Banque',type:'actif'}],
  ['101',{id:5,numero:'101',nom:'Capital',type:'capitaux'}],
  ['310',{id:6,numero:'310',nom:'Marchandises',type:'actif'}],
]);
const rec=(ligne,transformed)=>({id:ligne,ligneFichier:ligne,transformed});

test('journal Sage synthétique regroupé et équilibré par pièce',()=>{
  const csv=`Date;Journal;Pièce;Compte;Libellé;Débit;Crédit\n05/01/2026;VT;FAC-001;4111;Vente client;118000;\n05/01/2026;VT;FAC-001;707;Vente client;;100000\n05/01/2026;VT;FAC-001;443;TVA;;18000`;
  const parsed=parseCSV(Buffer.from(csv));
  const mapping={Date:'dateEcriture',Journal:'journalCode','Pièce':'numeroPiece',Compte:'compte','Libellé':'libelle','Débit':'debit','Crédit':'credit'};
  const records=parsed.rows.map(r=>rec(r.ligne,Object.fromEntries(Object.entries(mapping).map(([a,b])=>[b,r.data[a]]))));
  const out=prepareMigration('ecritures_journal',records,{accountsByNumber:accounts},{});
  assert.equal(out.summary.erreurs,0);assert.equal(out.summary.ecritures,1);
  assert.equal(out.summary.totalDebit,118000);assert.equal(out.summary.totalCredit,118000);
});
test('journal déséquilibré, compte absent et doublon refusés ligne par ligne',()=>{
  const out=prepareMigration('ecritures_journal',[
    rec(2,{dateEcriture:'2026-01-05',journalCode:'VT',numeroPiece:'F1',compte:'999',debit:'100'}),
    rec(3,{dateEcriture:'2026-01-05',journalCode:'VT',numeroPiece:'F1',compte:'707',credit:'90'}),
  ],{accountsByNumber:accounts,existingEntryKeys:new Set(['VT|2026-01-05|F1'])},{});
  assert.equal(out.summary.erreurs,2);
  assert.match(out.rows[0].errors.map(e=>e.message).join(' '),/absent|déséquilibrée|Doublon/);
});
test('balance ouverture équilibrée et date bascule obligatoire',()=>{
  const rows=[rec(2,{compte:'521',debit:'500000'}),rec(3,{compte:'310',debit:'200000'}),rec(4,{compte:'101',credit:'700000'})];
  const ok=prepareMigration('balance_ouverture',rows,{accountsByNumber:accounts},{dateBascule:'2026-01-01'});
  assert.equal(ok.summary.erreurs,0);assert.equal(ok.summary.totalDebit,700000);
  const bad=prepareMigration('balance_ouverture',rows,{accountsByNumber:accounts},{});
  assert.equal(bad.summary.erreurs,3);
});
test('stock initial positif, valeur cohérente, doublon stock refusé',()=>{
  const product={id:9,reference:'CIM50',nom:'Ciment 50kg',quantite:'0',uniteMesure:'sac'};
  const ok=prepareMigration('stock_initial',[rec(2,{referenceProduit:'CIM50',quantite:'100',coutUnitaire:'4500',valeurTotale:'450000'})],{products:[product],warehouses:[{id:1,nom:'Principal'}]},{});
  assert.equal(ok.summary.erreurs,0);assert.equal(ok.summary.valeurStock,450000);
  const bad=prepareMigration('stock_initial',[rec(2,{referenceProduit:'CIM50',quantite:'-1',coutUnitaire:'4500'})],{products:[{...product,quantite:'10'}]},{});
  assert.ok(bad.rows[0].errors.length>=2);
});
test('factures ouvertes soldes cohérents sans double comptage',()=>{
  const out=prepareMigration('factures_ouvertes',[
    rec(2,{sens:'client',tiersCode:'C001',tiersNom:'Client A',numeroFacture:'FAC-9',dateFacture:'15/12/2025',dateEcheance:'15/01/2026',totalHT:'100000',totalTVA:'18000',totalTTC:'118000',montantPaye:'18000',soldeRestant:'100000'}),
    rec(3,{sens:'fournisseur',tiersCode:'F001',tiersNom:'Fournisseur B',numeroFacture:'ACH-9',totalTTC:'50000',montantPaye:'0',soldeRestant:'50000'}),
  ],{clients:[{id:1,codeAuxiliaire:'C001',nom:'Client A'}],suppliers:[]},{dateBascule:'2026-01-01'});
  assert.equal(out.summary.erreurs,0);assert.equal(out.summary.soldeClients,100000);assert.equal(out.summary.soldeFournisseurs,50000);
});
test('factures ouvertes : tiers inconnu signalé à créer, une seule fois par tiers',()=>{
  const out=prepareMigration('factures_ouvertes',[
    rec(2,{sens:'client',tiersNom:'Nouveau Client',numeroFacture:'FAC-1',soldeRestant:'10000'}),
    rec(3,{sens:'client',tiersNom:'nouveau-client',numeroFacture:'FAC-2',soldeRestant:'20000'}),
  ],{clients:[],suppliers:[]},{dateBascule:'2026-01-01'});
  assert.equal(out.summary.erreurs,0);
  assert.equal(out.summary.tiersACreer.length,1);
  assert.equal(out.summary.tiersACreer[0].nom,'Nouveau Client');
});
test('factures ouvertes : rattachement par nom normalisé même avec code inconnu',()=>{
  const out=prepareMigration('factures_ouvertes',[
    rec(2,{sens:'client',tiersCode:'C999',tiersNom:'Société Générale',numeroFacture:'FAC-3',soldeRestant:'5000'}),
  ],{clients:[{id:7,codeAuxiliaire:'C001',nom:'societe generale'}],suppliers:[]},{dateBascule:'2026-01-01'});
  assert.equal(out.summary.erreurs,0);
  assert.equal(out.rows[0].normalized.tiersId,7);
  assert.equal(out.summary.tiersACreer.length,0);
});
test('factures ouvertes : code et nom de deux fiches différentes refusés',()=>{
  const out=prepareMigration('factures_ouvertes',[
    rec(2,{sens:'client',tiersCode:'C001',tiersNom:'Client B',numeroFacture:'FAC-4',soldeRestant:'5000'}),
  ],{clients:[{id:1,codeAuxiliaire:'C001',nom:'Client A'},{id:2,codeAuxiliaire:'C002',nom:'Client B'}],suppliers:[]},{dateBascule:'2026-01-01'});
  assert.equal(out.summary.erreurs,1);
  assert.match(out.rows[0].errors.map(e=>e.message).join(' '),/deux fiches différentes/);
});
