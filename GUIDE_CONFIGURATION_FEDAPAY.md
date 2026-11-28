# Guide de Configuration FedaPay pour ComptaOrion

> ⚠️ ÉTAT AU 28 NOV. 2026 (à lire avant ce guide) — Le parcours payant
> n'est PAS encore opérationnel, et ce guide décrit par endroits un flux
> qui n'existe pas :
> - **Il n'existe AUCUN endpoint d'initiation du paiement** : rien ne crée
>   l'inscription en attente (`inscriptions_en_attente`) ni la transaction
>   FedaPay, et l'interface ne propose aucun bouton « Procéder au
>   Paiement ». Sans cet endpoint, aucun webhook ne peut jamais se
>   déclencher. Le construire (mouvement d'argent) exige l'approbation
>   explicite de Cap.
> - **Secrets manquants en production** : le Worker Cloudflare ne contient
>   ni `FEDAPAY_SECRET_KEY` ni `FEDAPAY_WEBHOOK_SECRET` (vérifié le 28 nov. :
>   `POST /api/public/webhook/fedapay` répond 500 « FedaPay non configuré »).
> - **Vérification de signature corrigée le 28 nov.** : FedaPay signe
>   l'en-tête `X-FEDAPAY-SIGNATURE` au format `t=<timestamp>,s=<signature>`
>   avec le **secret propre à l'endpoint** (`wh_sandbox…` / `wh_…`), PAS
>   avec la clé secrète API ; l'ancien code lisait le schéma `v1` et
>   signait avec la clé API, donc aucun vrai webhook ne passait. La
>   vérification utilise désormais le SDK officiel
>   (`fedapay.Webhook.constructEvent`). Il faut donc configurer DEUX
>   secrets (voir §3 ci-dessous).
> - **Le webhook, une fois les secrets posés, a encore 3 écarts connus** :
>   (1) il ne crée pas le plan comptable SYSCOHADA de la nouvelle
>   entreprise (l'inscription gratuite, elle, le fait) ; (2) il n'applique
>   pas les 2 mois gratuits (décision du 20 nov. : `moisGratuits=2`,
>   facturation au 3e mois, commission sur les mois payés uniquement) —
>   l'abonnement et la vente sont créés au montant complet ; (3) le
>   renouvellement insère un NOUVEL abonnement alors que
>   `abonnements.entreprise_id` est UNIQUE → 500. À corriger avec la
>   décision de Cap (passage essai → payant).
> - **Ce qui fonctionne déjà** : l'e-mail de code de vérification (le mot
>   de passe temporaire n'est plus envoyé ; le client définit son mot de
>   passe via « Mot de passe oublié », qui fonctionne pour un compte non
>   vérifié) et la vérification ne touche pas l'abonnement payant (seul
>   l'abonnement d'essai voit ses dates réinitialisées).
>
> ### 3bis. Configurer le secret du webhook (obligatoire)
>
> 1. Dans le tableau de bord FedaPay : **Webhooks** → sélectionnez
>    l'endpoint `https://comptaorion.com/api/public/webhook/fedapay` →
>    **Copy key** (clé `wh_sandbox…` en test, `wh_…` en production — une
>    clé différente par endpoint et par environnement).
> 2. Ajoutez-la comme secret du Worker (elle n'est PAS la clé API) :
>    `FEDAPAY_WEBHOOK_SECRET=<clé wh_…>`.
> 3. Sans elle, le webhook répond 500 ; avec une mauvaise clé, 403.
>    Test local de la signature : `backend/test/fedapay-webhook.test.js`
>    (événement simulé, 7 tests).


## 📋 Présentation

ComptaOrion supporte maintenant un **système hybride de ventes** :
- **Ventes Commerciaux** : Les commerciaux prospectent et créent des abonnements clients
- **Ventes Web** : Les clients s'inscrivent et paient directement en ligne via **FedaPay**

FedaPay permet aux clients africains de payer avec :
- 📱 Mobile Money (MTN, Moov, Orange Money)
- 💳 Cartes bancaires locales et internationales
- 🌍 Couvre 8+ pays d'Afrique de l'Ouest

---

## 🚀 Configuration Étape par Étape

### 1. Créer un Compte FedaPay

1. Allez sur **https://dashboard.fedapay.com**
2. Cliquez sur "S'inscrire" et créez votre compte
3. Remplissez les informations de votre entreprise
4. Vérifiez votre email

### 2. Obtenir les Clés API

1. Connectez-vous à votre tableau de bord FedaPay
2. Allez dans **Paramètres** → **API Keys**
3. Vous verrez deux types de clés :
   - **Clés Sandbox** (pour les tests) :
     - `FEDAPAY_SECRET_KEY_SANDBOX`
     - `FEDAPAY_PUBLIC_KEY_SANDBOX`
   - **Clés Live** (pour la production) :
     - `FEDAPAY_SECRET_KEY_LIVE`
     - `FEDAPAY_PUBLIC_KEY_LIVE`

### 3. Configurer ComptaOrion

#### Option A : Via l'interface Replit (Recommandé)

1. Dans votre projet Replit, cliquez sur **Secrets** (icône 🔒)
2. Ajoutez les variables d'environnement suivantes :

```
FEDAPAY_SECRET_KEY=votre_cle_secrete_sandbox_ou_live
FEDAPAY_PUBLIC_KEY=votre_cle_publique_sandbox_ou_live
FEDAPAY_ENVIRONMENT=sandbox
```

3. Pour passer en production, changez :
```
FEDAPAY_ENVIRONMENT=live
```

#### Option B : Via fichier .env (Développement local)

Créez un fichier `.env` dans le dossier `backend/` :

```bash
# FedaPay Configuration
FEDAPAY_SECRET_KEY=votre_cle_secrete
FEDAPAY_PUBLIC_KEY=votre_cle_publique
FEDAPAY_ENVIRONMENT=sandbox  # ou 'live' pour la production

# Backend URL (pour les callbacks)
BACKEND_URL=https://votre-domaine-replit.com
```

### 4. Tester l'Inscription

#### Mode Sandbox (Tests)

1. Accédez à `https://votre-app.com/inscription`
2. Remplissez le formulaire d'inscription
3. Choisissez un plan
4. Cliquez sur "Procéder au Paiement"
5. Vous serez redirigé vers FedaPay
6. Utilisez les **numéros de test** fournis par FedaPay pour simuler un paiement :
   - Mobile Money : `+22997000001`
   - Carte : `4242 4242 4242 4242`

#### Mode Live (Production)

1. Changez `FEDAPAY_ENVIRONMENT=live`
2. Redémarrez votre application
3. Les vrais paiements seront traités

---

## 🔄 Flux d'Inscription Automatique

Voici ce qui se passe lorsqu'un client s'inscrit en ligne :

```
1. Client remplit le formulaire → /inscription
2. Client choisit son plan et paie via FedaPay
3. ✅ Paiement confirmé → Webhook activé
4. Système crée automatiquement :
   ├─ Entreprise (organisation du client)
   ├─ Utilisateur admin (avec mot de passe temporaire)
   ├─ Client SaaS (statut: actif, source: web)
   ├─ Abonnement (actif pour la durée choisie)
   └─ Vente (commission: 0, source: web)
5. 📧 Email automatique envoyé avec identifiants de connexion
```

---

## 📊 Suivi des Ventes dans Admin SaaS

Dans le module **Admin SaaS** → **Ventes**, vous verrez :

- **Ventes Commerciaux** : Ventes réalisées par vos commerciaux (avec commission)
- **Ventes Web** : Inscriptions directes en ligne (sans commission)

Vous pouvez filtrer par type pour voir :
- Le nombre de ventes par canal
- Le montant total par canal
- Les commissions à payer aux commerciaux

---

## 🔍 Vérification et Dépannage

### Vérifier que FedaPay est bien configuré

Exécutez cette commande dans le backend :

```bash
node -e "console.log(process.env.FEDAPAY_SECRET_KEY ? '✅ Configuré' : '❌ Non configuré')"
```

### Tester l'endpoint d'inscription

```bash
curl -X POST https://votre-app.com/api/public/inscription \
  -H "Content-Type: application/json" \
  -d '{
    "nomEntreprise": "Test Entreprise",
    "email": "test@test.com",
    "telephone": "+22997000000",
    "pays": "Bénin",
    "planId": "2",
    "dureeEnMois": "12",
    "methodePaiement": "fedapay"
  }'
```

Réponse attendue :
```json
{
  "success": true,
  "paymentUrl": "https://checkout.fedapay.com/...",
  "montantTotal": 358800,
  "devise": "XOF"
}
```

### Problèmes courants

**❌ "FedaPay n'est pas configuré"**
- Vérifiez que `FEDAPAY_SECRET_KEY` est bien défini dans les secrets
- Redémarrez l'application après avoir ajouté les clés

**❌ "Transaction failed"**
- Vérifiez que vous êtes en mode `sandbox` pour les tests
- Utilisez les numéros de test fournis par FedaPay
- Vérifiez les logs FedaPay : https://dashboard.fedapay.com/transactions

**❌ Le webhook ne fonctionne pas**
- Vérifiez que `BACKEND_URL` pointe vers votre domaine public
- Sur Replit, utilisez : `https://votre-projet.replit.app`
- Vérifiez dans FedaPay Dashboard que le webhook est bien appelé

---

## 💡 Conseils de Production

### Sécurité

1. **Ne jamais exposer** les clés secrètes dans le code
2. Utilisez toujours les **Secrets** de Replit pour stocker les clés
3. Activez la **validation de signature** dans FedaPay pour sécuriser les webhooks

### Performance

1. Activez les **emails automatiques** via SendGrid pour envoyer les identifiants
2. Configurez des **alertes** pour surveiller les paiements échoués
3. Testez régulièrement le processus en mode sandbox

### Support Client

1. Préparez un email de bienvenue avec :
   - Lien de connexion
   - Identifiants temporaires
   - Guide de démarrage rapide
2. Configurez SendGrid pour l'envoi automatique (voir `GUIDE_EMAILS.md`)

---

## 📞 Support

- **Documentation FedaPay** : https://docs.fedapay.com
- **Dashboard FedaPay** : https://dashboard.fedapay.com
- **Support FedaPay** : support@fedapay.com

---

## ⚠️ Limitations et Bonnes Pratiques

### Email et Multi-Entreprises

**IMPORTANT** : Chaque entreprise doit utiliser un **email unique** :
- ✅ **Recommandé** : Utilisez des emails différents pour chaque entreprise
- ❌ **Non supporté** : Créer plusieurs entreprises avec le même email

**Exemple** :
```
Entreprise A : contact@entrepriseA.com ✅
Entreprise B : contact@entrepriseB.com ✅
Entreprise A et B : contact@monemail.com ❌
```

**Pourquoi ?**
- Le système détecte les renouvellements par email
- Un même email créera un renouvellement au lieu d'une nouvelle entreprise
- Pour gérer plusieurs entreprises, utilisez des emails distincts

### Renouvellements

Les clients existants peuvent renouveler leur abonnement directement via `/inscription` :
- Le système détecte automatiquement les emails existants
- Crée un nouvel abonnement sans dupliquer l'entreprise/utilisateur
- Trackée comme vente web avec commission 0

## ✅ Checklist de Mise en Production

- [ ] Compte FedaPay créé et vérifié
- [ ] Entreprise vérifiée sur FedaPay
- [ ] Clés API Live obtenues
- [ ] Variables d'environnement configurées en mode `live`
- [ ] Tests effectués en mode sandbox
- [ ] URL de callback correctement configurée
- [ ] Emails de bienvenue configurés (SendGrid)
- [ ] Page d'inscription testée de bout en bout
- [ ] Monitoring des transactions activé
- [ ] Documentation email unique par entreprise communiquée aux utilisateurs

---

🎉 **Votre système d'inscription en ligne est prêt !**

Les clients peuvent désormais s'abonner et payer directement via la page `/inscription`, tandis que vos commerciaux continuent de gérer les clients B2B avec leurs commissions.
