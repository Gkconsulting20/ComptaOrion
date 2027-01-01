import { parseLocalizedNumber } from './dataImportParsers.js';

export const MIGRATION_ENTITY_TYPES = [
  { id: 'ecritures_journal', name: 'Journal / écritures Sage', champsRequis: ['dateEcriture','numeroPiece','compte'], champsOptionnels: ['journalCode','journalNom','referenceSource','libelleCompte','typeCompte','libelle','debit','credit','montant','sens','tiersCode','tiersNom'] },
  { id: 'balance_ouverture', name: 'Balance d’ouverture / à-nouveaux', champsRequis: ['compte'], champsOptionnels: ['libelleCompte','typeCompte','debit','credit','solde','sensSolde','tiersCode','tiersNom','tiersType'] },
  { id: 'stock_initial', name: 'Stock initial', champsRequis: ['quantite'], champsOptionnels: ['referenceProduit','nomProduit','coutUnitaire','valeurTotale','entrepot','uniteMesure'] },
  { id: 'factures_ouvertes', name: 'Factures ouvertes clients/fournisseurs', champsRequis: ['sens','numeroFacture','soldeRestant'], champsOptionnels: ['tiersCode','tiersNom','dateFacture','dateEcheance','totalHT','totalTVA','totalTTC','montantPaye'] },
];
export const isMigrationEntity = t => MIGRATION_ENTITY_TYPES.some(e=>e.id===t);
const cents = v => Math.round(Number(v||0)*100);
const money = c => c/100;
const clean = v => String(v ?? '').trim();
const norm = v => clean(v).toLocaleLowerCase('fr').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/g,'');
export function parseMigrationDate(value){
  const s=clean(value); if(!s) return null;
  let m=s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if(m) return validDate(+m[1],+m[2],+m[3]);
  m=s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if(m){let y=+m[3]; if(y<100)y+=2000; return validDate(y,+m[2],+m[1]);}
  if(/^\d{5}(\.\d+)?$/.test(s)){const d=new Date(Date.UTC(1899,11,30)+Math.floor(Number(s))*86400000); return d.toISOString().slice(0,10);}
  return null;
}
function validDate(y,m,d){const dt=new Date(Date.UTC(y,m-1,d)); if(dt.getUTCFullYear()!==y||dt.getUTCMonth()!==m-1||dt.getUTCDate()!==d)return null; return dt.toISOString().slice(0,10);}
function num(row,field,errors,{required=false,min=null}={}){
  const raw=row[field]; if(raw===undefined||clean(raw)===''){if(required)errors.push({champ:field,message:`Le champ "${field}" est requis`}); return null;}
  try{const v=parseLocalizedNumber(raw); if(min!==null&&v<min)errors.push({champ:field,message:`Le champ "${field}" ne peut pas être inférieur à ${min}`}); return v;}
  catch(e){errors.push({champ:field,message:e.message});return null;}
}
function debitCredit(row,errors){
  let debit=num(row,'debit',errors,{min:0})||0, credit=num(row,'credit',errors,{min:0})||0;
  const montant=num(row,'montant',errors,{min:0});
  if(montant!==null){const sens=norm(row.sens); if(['d','debit','dr'].includes(sens))debit=montant; else if(['c','credit','cr'].includes(sens))credit=montant; else errors.push({champ:'sens',message:'Sens attendu : Débit ou Crédit'});}
  const solde=num(row,'solde',errors);
  if(solde!==null){const sens=norm(row.sensSolde); if(solde>=0&&(!sens||['d','debit','dr'].includes(sens)))debit=solde; else if(solde>=0&&['c','credit','cr'].includes(sens))credit=solde; else if(solde<0&&(!sens||['d','debit','dr'].includes(sens)))credit=Math.abs(solde); else if(solde<0&&['c','credit','cr'].includes(sens))debit=Math.abs(solde); else errors.push({champ:'sensSolde',message:'Sens du solde attendu : Débit ou Crédit'});}
  if((debit>0&&credit>0)||(debit===0&&credit===0))errors.push({champ:'debit',message:'Chaque ligne doit contenir un débit ou un crédit positif, mais pas les deux'});
  return {debit:money(cents(debit)),credit:money(cents(credit))};
}
export function inferMigrationAccountType(numero,type){
  const aliases={actif:'actif',asset:'actif',passif:'passif',liability:'passif',produit:'produit',revenue:'produit',charge:'charge',expense:'charge',capitaux:'capitaux',equity:'capitaux'};
  if(clean(type)){const t=aliases[norm(type)]; if(!t)throw new Error(`Type de compte non reconnu : « ${type} »`); return t;}
  const n=clean(numero), c=Number(n[0]);
  if(c===1)return'capitaux'; if([2,3,5].includes(c))return'actif'; if(c===6||c===8)return'charge'; if(c===7)return'produit';
  if(c===4){if(/^40/.test(n)||/^419|^421|^431|^44/.test(n))return'passif'; if(/^41|^409|^422|^445|^47[16]/.test(n))return'actif'; throw new Error(`Compte de classe 4 ${n} : indiquez son type (actif ou passif) dans le fichier`);}
  return'passif';
}
function accountCheck(row,errors,context,options){
  const numero=clean(row.compte); if(!numero){errors.push({champ:'compte',message:'Le compte est requis'});return null;}
  const existing=context.accountsByNumber.get(numero);
  if(!existing&&!options.creerComptesManquants)errors.push({champ:'compte',message:`Compte ${numero} absent du plan comptable. Importez le plan ou cochez la création contrôlée des comptes manquants`});
  let type=null; try{type=existing?.type||inferMigrationAccountType(numero,row.typeCompte);}catch(e){errors.push({champ:'typeCompte',message:e.message});}
  return {numero,existingId:existing?.id||null,nom:clean(row.libelleCompte)||existing?.nom||`Compte ${numero}`,type};
}
export function prepareMigration(type,records,context={},options={}){
  context={accountsByNumber:new Map(),journalsByCode:new Map(),products:[],clients:[],suppliers:[],existingEntryKeys:new Set(),existingClientInvoiceNumbers:new Set(),existingSupplierInvoiceNumbers:new Set(),warehouses:[],...context};
  const rows=records.map(r=>({record:r,data:r.transformed||r.donneesTransformees||{},errors:[]}));
  let summary={lignes:rows.length,totalDebit:0,totalCredit:0,ecritures:0};
  if(type==='ecritures_journal'){
    const groups=new Map();
    for(const item of rows){const r=item.data,e=item.errors;
      const date=parseMigrationDate(r.dateEcriture); if(!date)e.push({champ:'dateEcriture',message:'Date invalide (JJ/MM/AAAA ou AAAA-MM-JJ attendu)'});
      if(date&&options.dateDebut&&date<options.dateDebut)e.push({champ:'dateEcriture',message:`Date antérieure à la période choisie (${options.dateDebut})`});
      if(date&&options.dateFin&&date>options.dateFin)e.push({champ:'dateEcriture',message:`Date postérieure à la période choisie (${options.dateFin})`});
      const piece=clean(r.numeroPiece||r.referenceSource); if(!piece)e.push({champ:'numeroPiece',message:'Numéro de pièce ou référence source requis pour regrouper l’écriture'});
      const journalCode=(clean(r.journalCode)||'OD').toUpperCase();
      const account=accountCheck(r,e,context,options); const amounts=debitCredit(r,e);
      item.normalized={dateEcriture:date,journalCode,journalNom:clean(r.journalNom)||journalCode,numeroPiece:piece,referenceSource:clean(r.referenceSource)||piece,compte:account,libelle:clean(r.libelle)||piece,tiersCode:clean(r.tiersCode),tiersNom:clean(r.tiersNom),...amounts};
      const key=`${journalCode}|${date}|${piece}`;
      if(!groups.has(key))groups.set(key,[]); groups.get(key).push(item);
      summary.totalDebit+=amounts.debit;summary.totalCredit+=amounts.credit;
    }
    summary.ecritures=groups.size;
    for(const [key,items] of groups){
      const d=items.reduce((s,i)=>s+cents(i.normalized.debit),0),c=items.reduce((s,i)=>s+cents(i.normalized.credit),0);
      if(items.length<2)items.forEach(i=>i.errors.push({champ:'numeroPiece',message:`Écriture ${key} : au moins deux lignes sont requises`}));
      if(d!==c)items.forEach(i=>i.errors.push({champ:'debit',message:`Écriture ${key} déséquilibrée : débit ${money(d)} / crédit ${money(c)}`}));
      if(context.existingEntryKeys.has(key))items.forEach(i=>i.errors.push({champ:'numeroPiece',message:`Doublon probable : l’écriture ${key} existe déjà dans ComptaOrion`}));
    }
    summary.groupes=[...groups.entries()].map(([key,items])=>({key,lignes:items.length,totalDebit:money(items.reduce((s,i)=>s+cents(i.normalized.debit),0)),totalCredit:money(items.reduce((s,i)=>s+cents(i.normalized.credit),0))}));
  } else if(type==='balance_ouverture'){
    const date=parseMigrationDate(options.dateBascule);
    if(!date)rows.forEach(i=>i.errors.push({champ:'dateBascule',message:'Choisissez une date de bascule valide'}));
    const piece=`SAGE-ANOUVEAU-${date||'DATE'}`;
    if(date&&context.existingEntryKeys.has(`AN|${date}|${piece}`))rows.forEach(i=>i.errors.push({champ:'dateBascule',message:'Une balance d’ouverture Sage existe déjà à cette date'}));
    const seen=new Map();
    for(const item of rows){const r=item.data,e=item.errors;const account=accountCheck(r,e,context,options);const amounts=debitCredit(r,e);
      const tiersType=norm(r.tiersType); if(tiersType&&!['client','fournisseur'].includes(tiersType))e.push({champ:'tiersType',message:'Type de tiers attendu : client ou fournisseur'});
      item.normalized={dateBascule:date,numeroPiece:piece,compte:account,libelle:`À-nouveaux Sage au ${date||''}`,tiersCode:clean(r.tiersCode),tiersNom:clean(r.tiersNom),tiersType,...amounts};
      summary.totalDebit+=amounts.debit;summary.totalCredit+=amounts.credit;
      const key=`${account?.numero}|${clean(r.tiersCode)}|${tiersType}`; if(seen.has(key))e.push({champ:'compte',message:`Ligne de balance en double pour ${key}`}); seen.set(key,item);
    }
    summary.ecritures=1;
    if(cents(summary.totalDebit)!==cents(summary.totalCredit))rows.forEach(i=>i.errors.push({champ:'debit',message:`Balance déséquilibrée : débit ${summary.totalDebit} / crédit ${summary.totalCredit}`}));
  } else if(type==='stock_initial'){
    const seen=new Set(); let valeur=0;
    for(const item of rows){const r=item.data,e=item.errors;
      const ref=clean(r.referenceProduit),nom=clean(r.nomProduit);
      if(!ref&&!nom)e.push({champ:'referenceProduit',message:'Référence ou nom du produit requis'});
      const product=context.products.find(p=>(ref&&clean(p.reference)===ref)||(!ref&&norm(p.nom)===norm(nom)));
      if(!product&&!nom)e.push({champ:'nomProduit',message:`Produit ${ref} introuvable : importez les produits ou fournissez son nom pour le créer`});
      const quantite=num(r,'quantite',e,{required:true}); if(quantite!==null&&quantite<=0)e.push({champ:'quantite',message:'La quantité initiale doit être positive'});
      let cout=num(r,'coutUnitaire',e,{min:0}); const total=num(r,'valeurTotale',e,{min:0});
      if(cout===null&&total!==null&&quantite>0)cout=total/quantite;
      if(cout===null){e.push({champ:'coutUnitaire',message:'Coût unitaire ou valeur totale requis'});cout=0;}
      if(total!==null&&quantite>0&&Math.abs(cents(total)-cents(quantite*cout))>1)e.push({champ:'valeurTotale',message:`Valeur incohérente : quantité × coût = ${money(cents(quantite*cout))}`});
      const key=product?`id:${product.id}`:`ref:${ref||norm(nom)}`; if(seen.has(key))e.push({champ:'referenceProduit',message:'Produit en double dans le fichier de stock initial'});seen.add(key);
      if(product&&Number(product.quantite||0)>0&&!options.autoriserAjoutStock)e.push({champ:'quantite',message:`${product.nom} a déjà ${product.quantite} en stock. Import refusé pour éviter un doublon, sauf option d’ajout explicite`});
      const entrepotNom=clean(r.entrepot); const warehouse=entrepotNom?context.warehouses.find(w=>norm(w.nom)===norm(entrepotNom)):context.warehouses[0];
      if(entrepotNom&&!warehouse)e.push({champ:'entrepot',message:`Entrepôt « ${entrepotNom} » introuvable`}); if(!warehouse)e.push({champ:'entrepot',message:'Créez d’abord un entrepôt (Stock → Entrepôts), puis relancez l’import du stock initial'});
      item.normalized={produitId:product?.id||null,referenceProduit:ref||product?.reference||null,nomProduit:nom||product?.nom,quantite,coutUnitaire:cout,valeurTotale:money(cents((quantite||0)*cout)),entrepotId:warehouse?.id||null,uniteMesure:clean(r.uniteMesure)||product?.uniteMesure||'pièce'};
      valeur+=item.normalized.valeurTotale;
    }
    summary.valeurStock=money(cents(valeur));summary.produits=rows.length;
  } else if(type==='factures_ouvertes'){
    const seen=new Set();let clients=0,fournisseurs=0;const tiersACreer=new Map();
    for(const item of rows){const r=item.data,e=item.errors;const sensRaw=norm(r.sens);const sens=['client','vente','c'].includes(sensRaw)?'client':(['fournisseur','achat','f'].includes(sensRaw)?'fournisseur':null);
      if(!sens)e.push({champ:'sens',message:'Sens attendu : client ou fournisseur'});
      const numero=clean(r.numeroFacture);if(!numero)e.push({champ:'numeroFacture',message:'Numéro de facture requis'});
      const tiersCode=clean(r.tiersCode),tiersNom=clean(r.tiersNom);if(!tiersCode&&!tiersNom)e.push({champ:'tiersNom',message:'Code ou nom du tiers requis'});
      const list=sens==='client'?context.clients:context.suppliers;
      const parCode=tiersCode?list.find(t=>clean(t.codeAuxiliaire)===tiersCode||clean(t.numeroClient)===tiersCode||clean(t.numeroFournisseur)===tiersCode):null;
      const parNom=tiersNom?list.find(t=>norm(t.nom||t.raisonSociale)===norm(tiersNom)):null;
      if(parCode&&parNom&&parCode.id!==parNom.id)e.push({champ:'tiersCode',message:`Code ${tiersCode} et nom « ${tiersNom} » désignent deux fiches différentes : corrigez le fichier pour éviter un doublon`});
      const tiers=parCode||parNom||null;
      if(!tiers&&!tiersNom)e.push({champ:'tiersCode',message:`Tiers ${tiersCode} introuvable : importez les tiers ou fournissez son nom`});
      if(!tiers&&tiersNom){const cle=`${sens}|${tiersCode||norm(tiersNom)}`;if(!tiersACreer.has(cle))tiersACreer.set(cle,{sens,code:tiersCode||null,nom:tiersNom});}
      const solde=num(r,'soldeRestant',e,{required:true});if(solde!==null&&solde<=0)e.push({champ:'soldeRestant',message:'Le solde restant d’une facture ouverte doit être positif'});
      let totalTTC=num(r,'totalTTC',e,{min:0});const paye=num(r,'montantPaye',e,{min:0})||0;const ht=num(r,'totalHT',e,{min:0});const tva=num(r,'totalTVA',e,{min:0});
      if(totalTTC===null)totalTTC=(solde||0)+paye;
      if(solde!==null&&Math.abs(cents(totalTTC)-cents(paye)-cents(solde))>1)e.push({champ:'soldeRestant',message:`Solde incohérent : TTC ${totalTTC} − payé ${paye} ≠ restant ${solde}`});
      if(ht!==null&&tva!==null&&Math.abs(cents(ht)+cents(tva)-cents(totalTTC))>1)e.push({champ:'totalTTC',message:'Total TTC incohérent avec HT + TVA'});
      const dateFacture=r.dateFacture?parseMigrationDate(r.dateFacture):(parseMigrationDate(options.dateBascule)||new Date().toISOString().slice(0,10));
      const dateEcheance=r.dateEcheance?parseMigrationDate(r.dateEcheance):null;
      if(r.dateFacture&&!dateFacture)e.push({champ:'dateFacture',message:'Date de facture invalide'});
      if(r.dateEcheance&&!dateEcheance)e.push({champ:'dateEcheance',message:'Date d’échéance invalide'});
      const key=`${sens}|${numero}`;if(seen.has(key))e.push({champ:'numeroFacture',message:'Facture en double dans le fichier'});seen.add(key);
      if(sens==='client'&&context.existingClientInvoiceNumbers.has(numero))e.push({champ:'numeroFacture',message:`Facture client ${numero} déjà présente`});
      if(sens==='fournisseur'&&context.existingSupplierInvoiceNumbers.has(numero))e.push({champ:'numeroFacture',message:`Facture fournisseur ${numero} déjà présente`});
      item.normalized={sens,tiersId:tiers?.id||null,tiersCode,tiersNom:tiersNom||tiers?.nom||tiers?.raisonSociale,numeroFacture:numero,dateFacture,dateEcheance,totalHT:ht??totalTTC,totalTVA:tva??0,totalTTC,montantPaye:paye,soldeRestant:solde};
      if(sens==='client')clients+=solde||0;else if(sens==='fournisseur')fournisseurs+=solde||0;
    }
    summary.soldeClients=money(cents(clients));summary.soldeFournisseurs=money(cents(fournisseurs));summary.factures=rows.length;summary.tiersACreer=[...tiersACreer.values()];
  }
  summary.totalDebit=money(cents(summary.totalDebit));summary.totalCredit=money(cents(summary.totalCredit));
  summary.erreurs=rows.filter(r=>r.errors.length).length;
  summary.valides=rows.length-summary.erreurs;
  return {rows,summary};
}
