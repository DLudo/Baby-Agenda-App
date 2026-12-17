#!/usr/bin/env bash
# Agenda bébé : met en place les notifications du chat et les garde-fous de facturation.
# À lancer dans Google Cloud Shell (console.cloud.google.com), après le passage au plan Blaze :
#   git clone https://github.com/DLudo/Baby-Agenda-App.git && cd Baby-Agenda-App && bash scripts/setup-push.sh
# Le script peut être relancé sans risque : il ne recrée pas ce qui existe déjà.
set -euo pipefail
P=baby-agenda-app
BUDGET=1            # montant mensuel, dans la devise du compte de facturation
NAME="Agenda bebe - coupe-circuit"
step(){ printf '\n\033[1;35m▸ %s\033[0m\n' "$*"; }

step "Projet $P"
gcloud config set project "$P" >/dev/null
BA=$(gcloud billing projects describe "$P" --format='value(billingAccountName)')
if [ -z "$BA" ]; then echo "Le projet n'est pas encore sur le plan Blaze : passe-le d'abord en Blaze dans la console Firebase."; exit 1; fi
BAID=${BA#billingAccounts/}
PN=$(gcloud projects describe "$P" --format='value(projectNumber)')

step "Activation des API nécessaires"
gcloud services enable cloudbilling.googleapis.com billingbudgets.googleapis.com pubsub.googleapis.com \
  cloudfunctions.googleapis.com run.googleapis.com eventarc.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com >/dev/null

step "Région des fonctions (alignée sur la base Firestore)"
LOC=$(gcloud firestore databases describe --database='(default)' --format='value(locationId)')
case "$LOC" in nam5) R=us-central1 ;; eur3) R=europe-west1 ;; *) R=$LOC ;; esac
echo "FN_REGION=$R" > functions/.env
echo "Firestore : $LOC → fonctions en $R"

step "Dépendances"
(cd functions && npm ci --no-audit --no-fund --silent)

step "Connexion Firebase"
FB="npx -y firebase-tools@latest"
$FB projects:list >/dev/null 2>&1 || $FB login --no-localhost

step "Déploiement des règles et des fonctions"
for i in 1 2 3; do
  if $FB deploy --only firestore:rules,functions --project "$P" --force --non-interactive; then break; fi
  [ "$i" = 3 ] && { echo "Échec du déploiement après 3 essais."; exit 1; }
  echo "Les droits se propagent souvent au premier déploiement : nouvel essai dans 60 s…"; sleep 60
done
$FB functions:artifacts:setpolicy --project "$P" --location "$R" --days 1 --force >/dev/null 2>&1 || true

step "Droits du coupe-circuit"
# Le compte de service des fonctions peut détacher la facturation de ce projet, et rien d'autre.
gcloud projects add-iam-policy-binding "$P" --member="serviceAccount:$PN-compute@developer.gserviceaccount.com" \
  --role=roles/billing.projectManager --condition=None >/dev/null
# Le service des budgets peut publier ses alertes sur le sujet écouté par la fonction.
gcloud pubsub topics describe budget-alerts >/dev/null 2>&1 || gcloud pubsub topics create budget-alerts >/dev/null
gcloud pubsub topics add-iam-policy-binding budget-alerts \
  --member=serviceAccount:billing-budget-alert@system.gserviceaccount.com --role=roles/pubsub.publisher >/dev/null

step "Budget de $BUDGET par mois avec alertes et coupe-circuit"
CUR=$(gcloud billing accounts describe "$BAID" --format='value(currencyCode)' 2>/dev/null || true); CUR=${CUR:-EUR}
EXIST=$(gcloud billing budgets list --billing-account="$BAID" --filter="displayName=\"$NAME\"" --format='value(name)' 2>/dev/null || true)
if [ -n "$EXIST" ]; then echo "Budget déjà en place."; else
  gcloud billing budgets create --billing-account="$BAID" --display-name="$NAME" \
    --budget-amount="${BUDGET}${CUR}" --filter-projects="projects/$P" \
    --threshold-rule=percent=0.5 --threshold-rule=percent=0.9 --threshold-rule=percent=1.0 \
    --notifications-rule-pubsub-topic="projects/$P/topics/budget-alerts" >/dev/null
  echo "Budget créé : $BUDGET $CUR par mois."
fi

step "Terminé"
echo "Les notifications sont prêtes. Dans l'app (ajoutée à l'écran d'accueil) : Réglages → Notifications → Activer."
echo "Au-delà de $BUDGET $CUR dans le mois, la facturation est détachée automatiquement et les notifications s'arrêtent."
