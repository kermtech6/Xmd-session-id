# KERM Session — générateur SESSION_ID pour KERM-MD V2

Génère une session WhatsApp (QR ou code d'appairage) via Baileys 6.7.23,
même version et même plateforme macOS que KERM-MD-2.
Le SESSION_ID produit est le base64 de `creds.json`, exactement le format
que `MakeSession` de KERM-MD-2 décode. Après connexion QR ou code,
la même session s'affiche directement sur le site avec un bouton Copy
(copiable 15 min) et elle est aussi envoyée en message privé WhatsApp
au numéro connecté.

## Déploiement Railway (recommandé, pas de sommeil)

Le repo contient déjà `railway.json` (builder Nixpacks, Node 20 via
`nixpacks.toml`, healthcheck `/health`, restart automatique) : rien à
configurer côté code, le serveur écoute `process.env.PORT` sur `0.0.0.0`.

1. [railway.com](https://railway.com) → **New Project** →
   **Deploy from GitHub repo** → `kermtech6/Xmd-session-id`.
   (Autoriser Railway sur le compte GitHub si demandé.)
2. Attendre la fin du build/déploiement (onglet **Deployments**, statut
   vert). Aucune variable d'environnement n'est requise.
3. Service → **Settings** → **Networking** → **Generate Domain** pour
   obtenir l'URL publique `https://….up.railway.app`.
4. Ouvrir l'URL : QR sur `/scan`, ou code d'appairage sur `/pair` avec
   le numéro du bot.
5. Le SESSION_ID arrive en message privé WhatsApp sur ce numéro.
6. Le coller comme variable `SESSION_ID` du service KERM-MD-2 sur
   Railway (avec `OWNER_NUMBER`, `SUDO`, `DATABASE_URL` ou
   `MONGODB_URL`), puis redéployer le bot et tester `.menu`.

⚠️ Railway n'est plus gratuit durablement (crédit d'essai puis payant),
mais le service ne s'endort pas comme sur Render gratuit.
Chaque visiteur a son propre job isolé (socket, QR/code et session
séparés) : plusieurs personnes peuvent générer leur session en même
temps sans se bloquer.

## Alternative gratuite : Render

Baileys exige un process long avec WebSocket : impossible sur Vercel seul.

1. Render → New → Blueprint → repo `kermtech6/Xmd-session-id`
   (le `render.yaml` crée le service web gratuit, Node 20, healthcheck `/health`).
2. Attendre le déploiement, ouvrir l'URL `https://xmd-session-id.onrender.com`.
3. QR (`/scan`) ou code d'appairage (`/pair`) avec le numéro du bot.
4. Le SESSION_ID arrive en message privé WhatsApp sur ce numéro.
5. Le coller comme variable d'environnement `SESSION_ID` du déploiement
   KERM-MD-2 (avec `OWNER_NUMBER`, `SUDO`, `DATABASE_URL` ou `MONGODB_URL`),
   puis redéployer le bot.

⚠️ Plan gratuit Render : le service s'endort après ~15 min sans visite et
met ~1 min à se réveiller. Ouvre la page et attends le QR avant de scanner.
Chaque visiteur a son propre job isolé, sans socket partagé.

## Option Vercel (front) + backend

Le site peut aussi vivre sur Vercel, l'API étant proxyée vers le backend
Render/Railway via `api/railway.js` : définir `SESSION_BACKEND_URL` sur
Vercel (URL du backend, sans slash final), puis redéployer.

## Local

```bash
npm install
npm start
```

→ http://localhost:3999

## Sécurité

- Ne partage jamais ton SESSION_ID : il donne accès à ton compte WhatsApp.
- Après connexion, le numéro rejoint automatiquement le groupe support
  KERM (best-effort, après l'affichage et l'envoi de la session).
- Page `/prompt` : prompts IA copiables pour créer un plugin,
  onglets séparés KERM XMD et KERM-MD V1.
- Après envoi, le socket du générateur se déconnecte et efface ses creds
  locaux pour ne pas entrer en conflit avec le bot déployé.
