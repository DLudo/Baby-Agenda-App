# Agenda bébé

Prototype mobile d'un agenda journalier pour bébé : la journée (7h → 6h) est découpée en créneaux de 15 minutes. Un appui sur un créneau ouvre le speed dial (Repas, Sieste, Lait, Coucher, Lever, Pleurs, Somnolence), un appui long révèle les sous-attributs (Facile / Difficile), et la poignée permet d'étendre le créneau.

Page statique autonome (`index.html`), sans étape de build : un import tel quel sur Vercel suffit.

## Données partagées (Firebase)

- **Authentication** : fournisseur « E-mail/Mot de passe » activé.
- **Firestore** : base créée, règles de `firestore.rules` publiées.
- Modèle : `users/{uid}.household` → `households/{hid}` (`members`) → `households/{hid}/entries/{id}` (`day`, `type`, `sub`, `start`, `span`).
- Liste de courses : champ `courses` du foyer, une table `id → {t, ok, by, at}` dont chaque article est écrit séparément ; aucune règle Firestore à publier.
- Le code d'invitation d'un foyer est son identifiant ; il s'affiche dans Réglages.
- Hors ligne : cache Firestore persistant + `sw.js` pour la page et les bibliothèques.
