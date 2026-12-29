# KERM Session — générateur SESSION_ID pour KERM-MD V2

Génère une session WhatsApp (QR ou code d'appairage) via Baileys 6.7.23,
même version et même plateforme macOS que KERM-MD-2.
Le SESSION_ID produit est le base64 de `creds.json`, exactement le format
que `MakeSession` de KERM-MD-2 décode. Il est envoyé en message privé
WhatsApp au numéro connecté, jamais exposé par l'API web.

## Déploiement gratuit recommandé : Render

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
Un seul utilisateur à la fois : c'est un socket partagé, génère ta session
puis laisse le service se réinitialiser (automatique après envoi).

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
- Le générateur ne rejoint aucun groupe/chaîne automatiquement.
- Après envoi, le socket du générateur se déconnecte et efface ses creds
  locaux pour ne pas entrer en conflit avec le bot déployé.
