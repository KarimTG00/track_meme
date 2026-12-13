# agent.md : suivi du projet track_meme

> Fichier de suivi tenu à jour à chaque session de travail : où en est le projet, ce qu'il reste à faire, ce qui a changé.
> **À lire en premier** avant de reprendre le travail, **à mettre à jour** à la fin de chaque session.

## Objectif

Repérer les actus chaudes, les faire analyser par une IA (score et tickers probables), retrouver les memecoins pump.fun liés à cette actu et envoyer le meilleur candidat sur Telegram. Le bot **alerte** et n'achète rien, sauf le test réel optionnel sur les usines à tokens (`src/trading/`, coupé par défaut, activé par l'utilisateur).

## Décisions prises

| Sujet | Choix |
|---|---|
| Langage | Node.js (ESM, Node 22+, testé sur Node 24) |
| Base de données | MongoDB hébergé sur **Railway** (pas Atlas), base `track_meme` |
| IA | **Groq** (`groq-sdk`), modèle choisi via `GROQ_MODEL` |
| Sources | Gratuites uniquement, **X et Reddit laissés de côté** pour l'instant |
| Tokens | Enregistrés **en continu**, puis recherche dans notre propre base (et non a posteriori) |
| Conservation | Tokens sans match supprimés après 48 h (index TTL), candidats et alertes gardés |
| Matching | Entonnoir : filtre large sur ticker, nom et mots-clés, puis marché et sécurité, puis vérification par l'IA |
| Sens de recherche | Les deux : actu → tokens des 48 dernières heures, et nouveau token → actus chaudes des 6 dernières heures |

## Avancement

| # | Étape | État |
|---|---|---|
| 0 | Préparation et test des sources | ✅ terminé |
| 1 | Collecte des tokens pump.fun | 🟡 code terminé, **collecte de 24 h à faire** |
| 2 | Collecte des actus et dédoublonnage | 🟡 code terminé et testé, **à observer sur 24 h** |
| 3 | Analyse IA (Groq) | ⏸️ **en pause depuis le 2026-12-06** (`ai.enabled: false` dans `config/scoring.json`) : on se concentre sur le radar de narratives |
| 4 | Matching et sélection | ⏸️ tourne mais sans alerte tant que l'analyse IA est en pause (pas de sujet chaud) |
| 5 | Alertes Telegram | 🟡 code terminé et testé avec un faux client, **message de test réel à envoyer** (`npm run telegram:test -- --send`) |
| 6 | Suivi des résultats | 🟡 actif sur Railway ; bilan avec `npm run results` |
| 6 bis | Étude de tous les nouveaux tokens (×2 à ×1000, caractéristiques) | 🟡 actif sur Railway ; rapport `npm run study` après 24 h de données |
| 6 ter | Radar de narratives (thèmes qui accélèrent sur pump.fun) | 🟡 2026-12-07 : **narratives de fond** (👑 registre, classement, détrônement ; 🌊 vagues suivies en temps réel, pause au déclin) alimentées par le radar (🌱 / ⏳ / 🔥, sans alerte propre) ; à observer (`/fond`, seuils section `fond`) |
| 6 quater | Observation des usines à tokens Meteora (`src/operators/watch.js`) | 🟡 2026-12-09 : détection par empreinte, suivi et coupures enregistrés (`operator_launches`), `/operateur` ; à observer 1 à 2 semaines pour savoir s'il existe un signal de coupure |
| 7 | Test sans argent (2 à 4 semaines) | ⏳ à faire |
| 8 | Hébergement, X et autres sources | 🟡 **hébergé sur Railway** depuis le 5 décembre (service `track_meme`, déployé depuis GitHub) ; X et autres sources plus tard |

## Reste à faire

### Côté utilisateur
- [x] Bot déployé sur **Railway** le 5 décembre vers 03:05 (heure de Paris), avec toutes les étapes. Vérifié en base : 62 tokens en 10 min (tous avec `initialBuy`), 32 articles en 15 min, 3 sujets analysés. **Ne plus lancer `npm start` sur le PC** : deux collecteurs sur la même base créeraient des sujets en double. Les scripts de lecture (`results`, `stories`, `match:test`, `stats`) restent utilisables en local
- [ ] Sur Railway, vérifier que `MONGODB_URI` utilise l'adresse **interne** (`${{MongoDB.MONGO_URL}}`, hôte `mongodb.railway.internal`) : plus rapide et sans trafic sortant facturé. Garder l'adresse publique dans le `.env` local
- [ ] Sur Railway, laisser **Serverless / App Sleeping désactivé** (le bot doit tourner en continu)
- [ ] Calibrer : `npm run ai:test -- --limit 30` (analyse sans rien enregistrer), puis noter à la main si les scores sont sensés. Ajuster le prompt (`src/ai/prompt.js`) ou les seuils (`config/scoring.json`)
- [ ] Ensuite : `npm run stats` (volume de tokens) et `npm run stories -- --detail` (sujets et regroupements), pour régler les seuils

- [ ] Envoyer un message de test réel : `npm run telegram:test -- --send` (vérifie que le message s'affiche bien sur Telegram)
- [x] Relancer `npm start` avec les étapes 4 et 5 (fait par l'utilisateur le 5 décembre)
- [x] Étape 6 active (incluse dans le déploiement Railway)
- [ ] Tester le matching à la demande : `npm run match:test` (sujets réels), `npm run match:test -- --all --hours 12`, ou `npm run match:test -- --terms=mot1,mot2` (sujet fictif)
- [ ] Décider si l'on ajoute une clé PumpPortal approvisionnée (0,02 SOL) pour les vrais acheteurs uniques et l'activité des toutes premières minutes (optionnel)

### Prochaine étape : étape 7, test sans argent (2 à 4 semaines)
- [x] Bot 24 h/24 : hébergé sur Railway (chaque push sur GitHub redéploie ; l'arrêt propre sur SIGTERM et l'enregistrement des trous de collecte couvrent les redémarrages)
- [ ] Chaque semaine : `npm run results -- --days 7`. Comparer alertes et témoins, et les témoins par tranche de score, verdict IA et sujet chaud ou non
- [ ] Recalibrer `config/matching.json` (seuils d'alerte, barème) et `config/scoring.json` (seuil « chaud ») selon ce qui marche vraiment
- [ ] Critère de réussite à fixer avec l'utilisateur (ex. médiane du maximum ≥ ×2 et moins de la moitié des alertes divisées par 2 à 1 h)

### Radar de narratives : à surveiller
- [ ] Vérifier la recherche web avec la consigne resserrée (l'actu doit porter sur la même chose précise, champ `link`) : non revérifiée le 2026-12-06, quota Groq épuisé par les tests
- [ ] Quota Groq : explications + recherches web partagent les 200 000 tokens/jour par modèle ; baisser `newsCheck.maxSearchesPerDay` si des 429 reviennent
- [ ] Après quelques jours : `npm run narratives:results` (groupes 🔥 confirmées / ⏳ concentrées sans actu) pour voir si l'actu améliore vraiment le résultat

### Usines à tokens : à surveiller
- [ ] Premier message 🔁 (nouvelle config reliée) : vérifier que la nouvelle config a le même comportement (silence avant le retrait) avant `/reel_usine_code`
- [ ] Variantes papier « silence » : après une trentaine de tokens, comparer `silence-1s` / `2s` / `3s` dans `/papier`, l'avance médiane et les faux signaux. Le réel (`/reel`) mesure le délai d'une vraie vente
- [ ] Réel : l'utilisateur crée un portefeuille dédié, met `SOLANA_PRIVATE_KEY` dans Railway et envoie `/reel_on`. Après 10 à 20 trades : délai médian, part sous 1 / 2 / 3 s, écart avec le papier. Si trop lent : envoi par Helius Sender ou Jito
- [ ] Après 1 à 2 semaines : regarder dans `operator_launches` si la coupure suit un seuil (SOL dans le pool, durée, pic). Sinon, s'en tenir à l'écart
- [ ] Vérifier que les alertes 🏭 n'attrapent pas d'autres plateformes (empreinte : `config/operators.json`, section `fingerprint`)
- [ ] Quota Helius : ~1 à 2 notifications/s sur le WebSocket, quelques requêtes par création et par cycle suivi

### Plus tard
- [ ] Étape 5 (optionnel) : résumé périodique automatique, autres commandes (`/status`, `/top`). `/recap` existe déjà
- [ ] Étape 6 : maximum relevé toutes les 5 min seulement (les pics très courts échappent). Possible plus tard avec les bougies d'une API de prix
- [ ] Étape 4 : PumpPortal `subscribeTokenTrade` (payant : clé approvisionnée d'au moins 0,02 SOL) pour l'activité des toutes premières minutes et les acheteurs uniques
- [ ] Étape 4 : part du créateur calculée depuis `initialBuy`, enregistré seulement pour les tokens collectés après le redémarrage du 5 décembre
- [ ] Reddit, si la création d'une app devient possible : le test OAuth existe déjà dans `test-sources.js`

## Points d'attention (constatés)

- **ipfs.io** répond souvent 429 : les métadonnées passent par Pinata puis Filebase en secours.
- **Reddit** est mis de côté : sans app, l'API répond 403 et les flux RSS 404/429, et Reddit ne permet pas de créer d'app pour l'instant. Il est remplacé par les **tendances Bluesky**, qui donnent pour chaque sujet l'heure de départ, le nombre de posts, la catégorie et un résumé.
- **RPC Solana public** répond 429 : on utilise Helius (gratuit). `getTokenLargestAccounts` échoue sur les gros tokens (BONK), mais fonctionne sur les tokens pump.fun récents.
- **CNN** : flux RSS abandonné. **CoinDesk** refuse les requêtes automatiques. Les deux sont retirés, et on ne contourne pas leurs blocages.
- Volume PumpPortal observé : de 1 à 10 tokens par minute selon l'heure (à confirmer sur 24 h).
- Environ 7 % des tokens n'ont aucune métadonnée (pas d'`uri`) : ils ont le statut `none`.
- **Actus, volume** : environ 250 articles récents au premier passage (387 de plus de 6 h ignorés), regroupés en environ 220 sujets, dont environ 16 couverts par plusieurs sources (nuit du 4 au 5 décembre, à revoir de jour).
- **Regroupement** : précis après correctif (un terme commun doit venir des titres), mais quelques **doublons** restent, par exemple deux sujets pour l'exécution de Fort Hood (« Supreme Court clears way… » et « Supreme Court allows Nidal Hasan's execution… »).
- **Google Trends** : le titre est une recherche en minuscules (« 76ers »). Il est remplacé par un vrai titre d'article dès qu'un média couvre le sujet.
- **Railway** : latence d'environ 100 à 200 ms par requête, d'où les écritures groupées. Une requête par article donnait plus de 3 min au premier passage, contre 43 s maintenant.
- **Buzz Bluesky** : peu de mentions la nuit (environ 20 par minute sur environ 1 600 posts lus). À évaluer de jour. Faux positifs possibles avec des bigrammes trop courants dans les posts (« san diego », « high school ») : à filtrer si ça gonfle la viralité.
- **Limites Groq (compte gratuit, modèle `openai/gpt-oss-120b`)** : 1 000 requêtes par jour et 8 000 tokens par minute. Un lot de 6 sujets coûte environ 2 000 à 2 500 tokens et prend 2 à 4 s, soit au plus environ 3 lots par minute. Budget fixé à 900 requêtes par jour (`config/scoring.json`), usage compté dans la collection `ai_usage`.
- **Pré-filtre IA** : la nuit, seuls environ 3 à 13 sujets sur environ 220 dépassent la viralité 5. Ce seuil (`ai.minVirality`) pourra baisser, car le budget le permet largement.
- **Qualité IA (premier test sur 18 sujets)** : jugements sensés. Clinton et les « Muskrats » de Musk : 66/100 ; F-16 d'Ormuz : 42/100 (actu sérieuse, faible potentiel mème) ; sujets sportifs Google Trends : 25 à 30. Les sujets sensibles (décès, torture) sont bien repérés. L'IA abrégeait les tickers (`KARN`, `TYCO`), d'où un prompt corrigé pour préférer les mots entiers.
- **Données marché (étape 4)** : PumpPortal `subscribeTokenTrade` est **payant** (clé approvisionnée d'au moins 0,02 SOL). **DexScreener** est retenu (gratuit, 30 adresses par requête, 300 requêtes/min) : il indexe presque tout de suite les tokens pump.fun (58 sur 60 tokens de moins de 10 min). Il ne donne pas les acheteurs uniques : le nombre d'achats sur 5 min sert d'approximation. L'API frontend de pump.fun ne fonctionne pas.
- **Holders** : `getTokenLargestAccounts` (Helius) renvoie des comptes de tokens. Le plus gros est la bonding curve (ou le pool PumpSwap après migration) : il est exclu du top 10, c'est une approximation.
- **Accélération** : un token de moins d'une heure a toujours vol 5 min = vol 1 h (accélération 12). Elle est donc pondérée par l'activité (transactions 5 min / 30), sinon un token mort obtenait 20 points.
- **Copies** : beaucoup de tokens portent le même ticker (ex. 12 « fomo » en 6 h). Le classement par activité choisit le plus actif.
- **Seuils (assouplis le 5 décembre)** : analyse IA dès une viralité de 2 (au lieu de 5), sujets surveillés par le matching dès 40/100 (au lieu de 50), « chaud » dès 60/100 (au lieu de 70). Avec les anciens seuils, sur 24 h : 48 sujets analysés sur 805, aucun sujet chaud (maximum environ 69 au moment de l'analyse), matching à l'arrêt dès le matin, 48 requêtes Groq sur 900. **À réévaluer avec `npm run results`** après quelques jours : si les alertes sont trop bruitées, remonter `ai.hotThreshold` ou `alert.minFinal`.
- **Scores qui baissent** : la fraîcheur (/20) retombe à 0 en 6 h et le score est recalculé chaque minute. Le score affiché après coup (`npm run stories`) est donc plus bas que celui du moment de l'analyse.

## Structure du code

```
src/
  config.js                  paramètres (délais, passerelles IPFS, durée de conservation…)
  index.js                   point d'entrée : tokens et actus (--only=tokens|news, --dry-run, --no-buzz)
  lib/logger.js              logs horodatés à niveaux (LOG_LEVEL, par défaut problèmes et alertes seulement)
  lib/normalize.js           normalisation ticker, nom et mots-clés (accents, leet : B1GGIE -> BIGGIE)
  db/mongo.js                connexion MongoDB
  db/indexes.js              index (mint unique, TTL expireAt, symbolNorm, words…)
  db/token-store.js          stockage MongoDB et mode dry-run
  collectors/pumpportal.js   WebSocket PumpPortal : reconnexion et détection de silence
  collectors/metadata.js     métadonnées IPFS : file, concurrence 5, nouvelles tentatives, passerelles de secours
  collectors/token-collector.js  assemble flux, stockage et métadonnées
  db/news-store.js           articles et sujets (écritures groupées), mode dry-run
  news/fetchers.js           lecture des sources : Google Trends, Google News, RSS, Hacker News, Bluesky tendances
  news/text.js               termes d'un article (mots et bigrammes), fréquences (IDF) sur 48 h
  news/clusterer.js          regroupement en sujets (recouvrement pondéré, index inversé en mémoire)
  news/scoring.js            fraîcheur /20 et viralité /25 (paramètres dans config/scoring.json)
  news/bluesky-buzz.js       compte les mentions des sujets dans le flux Bluesky en direct (Jetstream)
  news/news-collector.js     orchestration : interrogations, regroupement, scores toutes les minutes, fusion des doublons
  ai/groq.js                 client Groq (JSON à schéma strict, respect des limites, comptage dans ai_usage)
  ai/prompt.js               prompt système, schéma de réponse, construction du message (lot et sujets connus)
  ai/story-analyzer.js       étape 3 : pré-filtre, lots, scores IA, tickers, fusion des doublons, détection « chaud »
  matching/token-search.js   étape 4 : recherche des tokens d'un sujet (ticker exact, dé-leet, nom, mots pondérés par rareté), index inverse
  matching/market.js         données DexScreener groupées (achats/ventes 5 min, volumes, accélération, market cap), cache 20 s
  matching/safety.js         RugCheck, top 10 holders (Helius), part et nombre de tokens du créateur ; cache 10 min
  matching/verifier.js       vérification Groq groupée par sujet : yes / no / uncertain, cache par (sujet, token)
  matching/candidate-score.js  score final /100 et raisons d'élimination
  matching/matcher.js        orchestration : sujets surveillés toutes les 30 s, nouveaux tokens, sujets devenus chauds, alertes
  db/matching-store.js       collections candidates (TTL 7 jours) et alerts (status pending_send)
  telegram/client.js         API Bot Telegram : messages HTML, 1 message/s, nouvelles tentatives (429 retry_after, 5xx, réseau)
  telegram/format.js         mise en forme d'une alerte (actu, marché, sécurité, correspondance, verdict IA, liens)
  telegram/notifier.js       étape 5 : envoie les alertes pending_send (réservation atomique), expire celles de plus de 10 min
  telegram/commands.js       commandes /recap [heures], /narratives, /fond, /suivis, /stop, /operateur, /usines, /suivre_, /oublier_ et /help (getUpdates, chat autorisé seulement)
  tracking/tracker.js        étape 6 : suivi du market cap des alertes et des témoins (collection tracking), réponses Telegram à +1 h et +6 h
  study/token-study.js       étude de TOUS les nouveaux tokens pump.fun (collection token_study) : multiples, holders, instantanés
  operators/paper.js         paper trading sur les usines suivies : variantes de config/trading.json (paliers, suiveur, silence), /papier
  operators/capital.js       capital réinvesti : moitié des gains rejouée, moitié de côté
  operators/trail.js         piste de l'argent entre exécutants : relie une nouvelle config à une usine suivie
  operators/poolfeed.js      écoute en direct des pools finaux (WebSocket) pour les variantes « silence »
  trading/solana.js          transactions Solana sans dépendance : clé, signature, achat / vente sur un pool DAMM v2
  trading/live.js            trading réel (règle silence), /reel, /reel_on, /reel_off, /reel_vendre ; collections live_trades, live_settings
  operators/watch.js         usines à tokens Meteora DBC : détection par empreinte (WebSocket Helius), suivi des cycles, coupures, /operateur
  narratives/radar.js        radar de narratives : mots des noms de tokens qui accélèrent (créateurs distincts, argent qui suit, actus liées), alertes, collection narratives
config/
  sources.json               sources d'actus et fréquences d'interrogation (modifiable)
  scoring.json               seuils de regroupement et barème des scores (modifiable)
  matching.json              seuils du matching, de la sécurité, du score final, des alertes et de l'envoi Telegram (modifiable)
  study.json                 fréquence des relevés, paliers, instantanés et durée de conservation de l'étude des tokens
  trading.json               mise, objectif, stop, frais et délai du paper trading
  operators.json             empreinte des usines à tokens, fréquence du suivi, zone de risque
  narratives.json            fenêtres, seuils, mots ignorés et alertes du radar de narratives
scripts/
  test-sources.js            test de toutes les sources (npm run test:sources)
  token-stats.js             bilan des tokens collectés (npm run stats)
  stories.js                 meilleurs sujets avec le détail de leurs scores (npm run stories -- --detail --analyzed)
  ai-test.js                 analyse IA de vrais sujets sans rien enregistrer (npm run ai:test -- --limit 30 --all)
  match-test.js              matching de vrais sujets sans rien enregistrer (npm run match:test -- --all, --terms=a,b, --no-verify)
  telegram-test.js           aperçu d'une alerte construite sur un vrai token (npm run telegram:test -- --terms=a,b), envoi avec --send
  results.js                 bilan des résultats : alertes et témoins, par tranche de score, verdict IA, sujet chaud (npm run results -- --days 30)
  study.js                   rapport de l'étude : taux ×2 à ×1000, stratégies à 1 $ par token, caractéristiques (npm run study -- --days 7 --fee 2.5)
  narratives.js              radar de narratives en lecture seule : thèmes du moment et historique (npm run narratives -- --days 7)
```

## Journal des modifications

### 2026-12-13
- **Ordres réels renvoyés en boucle** (demande de l'utilisateur, après deux pertes). Dog Think : achat envoyé une fois, jamais arrivé sur la chaîne (signature inconnue), blockhash périmé en ~33 s (blocs de 0,22 s). Hiyori : achat passé en 0,4 s, silence vu à temps, vente envoyée 2,2 s avant le rug mais jamais arrivée, 2e essai prévu après le rug : −0,08 SOL (papier 1 s : −4,8 %). Les frais n'y étaient pour rien (0,0001 SOL de priorité, les autres payaient moins de 0,000001). `LiveTrader.#resend` : la même transaction signée est renvoyée toutes les `resendMs` (300 ms), au plus `resendMaxSec` (40 s), jusqu'à ce qu'on connaisse son sort (`rec.settled`, posé par `#wait` et `#waitSale`) ; sans risque, une signature ne passe qu'une fois. Tests : faux réseau corrigé (une signature ne s'exécute qu'une fois, mode `lose` = signature perdue pour de bon), 56 tests, dont vente perdue deux fois puis passée au 1er essai, achat perdu deux fois puis passé une seule fois.
- **Les rugs suivent-ils les achats des particuliers ?** (lecture seule, 14 derniers rugs de 2rzaqpgs) Non : le dernier achat extérieur précède le retrait de 4 à 35 s et ne fait que 0,01 à 0,05 SOL (0,54 SOL une fois) ; les achats extérieurs totalisent 0,1 à 2 SOL par cycle (11 SOL une fois) pour un pool de 11,5 SOL.
- **Suivre une usine qui change de config : la piste de l'argent** (demande de l'utilisateur). L'exécutant change déjà à chaque token (206 pour 206 lancements de 2rzaqpgs) ; c'est la config qui identifie l'usine. Le SOL passe d'un exécutant au suivant par 3 à 10 étapes (18 pistes sur 20 retrouvées ; les 2 autres finissent sur un portefeuille très actif). `src/operators/trail.js` (`traceBack`) et `OperatorWatch.#findOrigin` : aux 3 premiers lancements d'une config jamais vue, recherche par exécutant, puis bénéficiaire, puis argent. Si le lien mène à une usine suivie : config suivie automatiquement (`successors` dans `operator_executors/__followed`, champ `root` sur le lancement), message 🔁, papier continué ; le **réel attend `/reel_usine_code`** (`allowed` dans `live_settings`). `/oublier_code` coupe le lien. Testé en déguisant de vrais lancements : 4 usines sur 4 reliées en 1 à 13 s (13 à 72 appels), 7 usines témoins non rattachées. Pas encore vu sur un vrai changement de config ; origine de `6pk2jkmj` non retrouvée.
- **Le silence vient-il de leur ordre de retrait en attente ?** (question de l'utilisateur, lecture seule) Non : sur 9 rugs mesurés (8 de 2rzaqpgs, 1 de dhsgsoiw), le blockhash du retrait a 10 à 13 slots (~2 s), comme leurs échanges normaux (4 à 17), alors que le dernier échange date de 14 à 91 slots. L'ordre est donc fabriqué après le début du silence ; dans le pire cas (silence de 14 slots), 3 slots après.

### 2026-12-12
- **Réel limité à `2rzaqpgs`, papier sur les quatre usines à silence** (demande de l'utilisateur) : `live.factories` = `2rzaqpgs`. Variantes silence sur `2rzaqpgs`, `dhsgsoiw`, `4tsnwymu` et `6pk2jkmj` (ajoutée aussi aux usines suivies, donc alertes Telegram). `axwlfkfb`, `57swh7tr` et `fl2qfjim` restent exclues : silence non exploitable.
- **Interface allégée** (demande de l'utilisateur) : seules `silence-1s` / `2s` / `3s` restent actives et visibles (interface, `/papier`, `/suivies`). Les six autres, dont `silence-capital`, passent dans `paper.archived` (`config/trading.json`) : plus de nouveaux trades, historique intact dans `paper_trades`, positions ouvertes menées à leur terme. Le réel garde la règle paliers + capital réinvesti. Historique par 20 lignes : `/api/trades?limit=` pour le tableau, `/api/history` allégé pour les totaux et le graphique.
- **Paliers de 5 % tous les +10 %, capital réinvesti, bouton Vendre** (demandes de l'utilisateur) : 5 % de la position de départ vendus à chaque +10 %, le reste au silence ; un trade à la fois ; gain = moitié ajoutée à la mise, moitié de côté ; perte = on continue avec la somme diminuée. Dans le **réel** et dans une variante papier `silence-capital` (2 s). `src/operators/capital.js` recalcule le capital depuis les trades terminés (rien à reprendre après un redémarrage). Réel : capital sous 0,01 SOL = arrêt, `/reel_on 0.1` pour repartir ; papier : remis à 0,1 et compté. Nos petites ventes sont reconnues par la variation de prix (exacte sur 10 ventes réelles) pour ne pas retarder le signal de silence. Interface : section « Trading réel » et bouton « Vendre » (deux appuis) sur chaque position papier ou réelle (`POST /api/sell`, mot de passe + en-tête `x-track-meme`). Testé : 53 contrôles réel, papier, écran ordinateur et mobile.
- **Rejeu de cette règle sur 45 trades 2rzaqpgs** (capital réinvesti / mise fixe 0,1) : vente en 1 s +2,43 / +0,92 SOL ; 2 s +0,33 / +0,34, capital épuisé 4 fois ; 3 s -0,44 / -0,47, épuisé 10 fois. Les paliers rapportent un peu moins que tout garder jusqu'au silence (1 s : +0,92 contre +1,19 à mise fixe) et ne rendent que ~9 % de la mise en moyenne sur un rug.
- **Trading RÉEL, règle silence** (demande de l'utilisateur : mesurer l'impact d'un vrai achat et d'une vraie vente, comparer aux sorties papier 1 / 2 / 3 s) : `src/trading/solana.js` (clé, adresses dérivées, message, signature, instructions `swap2` DAMM v2, sans dépendance) et `src/trading/live.js` (achat, écoute, vente, reprise, bilan). **Coupé par défaut** : il faut `SOLANA_PRIVATE_KEY` dans Railway puis `/reel_on`. Capital de départ 0,1 SOL réinvesti (voir ci-dessous), 1 position, arrêt à 0,2 SOL de perte sur 24 h. La vente part dès le signal ; `/reel` donne le délai réel et compare aux variantes papier sur les mêmes tokens. Testé : simulation d'achat, de vente et de fermeture sur un vrai pool 2rzaqpgs (0,25 % de frais, le papier compte 1 %) ; 37 contrôles sur un faux réseau (refus, envois perdus, rug, redémarrages, écoute coupée, limites, clé jamais affichée). **Aucune vraie transaction envoyée à ce jour.**
- **`dhsgsoiw` et `4tsnwymu` ajoutées** (accord de l'utilisateur) aux variantes papier silence et aux usines suivies (`config/operators.json`, pas besoin de `/suivre_`).
- **Les autres usines fonctionnent-elles comme `2rzaqpgs` ?** (demande de l'utilisateur, lecture seule, aucun code modifié ; 122 tokens, 7 usines avec pool final connu ; les autres se sont arrêtées avant ces relevés). Flottes distinctes (~10 portefeuilles communs seulement). **Même silence avant le retrait** : `DHSGSoiW` (médiane 22 slots, 29 sur 30 assez longs pour une vente en 1 s, 0,9 pause de plus de 8 slots par 10 min) ; `4tsnwYmu` (26 slots, 23 sur 32, 16 pauses par 10 min : elle fait souvent vendre trop tôt) ; `6PK2JkmJ` (23 slots, 7 tokens, trop peu). **Non exploitables** : `AXWLfKFb` et `57Swh7tR` (échanges toutes les ~2 s, silence final 8-9 slots, aucun signal ; minuterie maximale ~4 min et ~14 min mais beaucoup de retraits avant), `FL2QfJim` (vente massive du créateur au lieu d'un retrait, 89 pauses par 10 min, arrêtée le 11/12).
- **Rejeu de la règle silence (8 slots, achat à 30 s, 0,1 SOL) sur ces usines** : `DHSGSoiW` 25 trades, +0,33 SOL en 1 s (1 rug), +0,20 en 2 s (2 rugs), -0,17 en 3 s (5 rugs) ; `4tsnwYmu` 29 trades, +0,45 / +0,44 / +0,30 (0 / 0 / 1 rug) ; `6PK2JkmJ` 5 trades, +0,07 / -0,07 / -0,06. Seuil de 12 slots : meilleur sur les 15 premiers tokens, pas confirmé sur les suivants, donc non retenu. Témoin : 8 tokens récents de `2rzaqpgs` (12/12, hors des 45) = -0,04 / -0,16 / -0,36.
- **Variantes papier « silence »** (demande de l'utilisateur) : `src/operators/poolfeed.js` (accountSubscribe en `processed` sur le pool final, slotSubscribe comme battement : une connexion figée ne compte pas comme un silence) et `silence-1s` / `2s` / `3s` dans `config/trading.json` (2rzaqpgs seulement ; achat 30 s après la graduation, vente après 1,7 s sans échange, ordres remplis en 1, 2 ou 3 s). Champ `silence` sur le trade (durée, avance sur le retrait `leadMs`, `resumed` si faux signal), écoute gardée 60 s après la vente pour mesurer l'avance. Affichage dans `/papier` et l'interface (8 couleurs validées). Testé : silence puis retrait, faux signal, connexion figée, coupure, redémarrage pendant une vente, retrait avant l'achat ; variantes à paliers inchangées. En direct sur un vrai pool (HmLH, lecture seule) : silence de 10,1 s avant le retrait, aucune pause de plus de 1,7 s avant.
- **Analyse des portefeuilles de `2rzaqpgs`** (demande de l'utilisateur, lecture seule, aucun code modifié ; 45 tokens + 7 hors échantillon initial) : 443 portefeuilles fixes font presque tous les échanges, les portefeuilles extérieurs sont quasi absents. Ils ne vendent pas avant le retrait (part des ventes stable, ~50 %) mais **cessent d'échanger juste avant** : silence final médian de 24 slots (~5 s, slot mesuré à 0,21 s), 8 à 73 slots. Ils revendent leurs tokens après le retrait.
- **Rejeu, entrée 30 s après la graduation, vente après 8 slots (~1,7 s) sans échange**, mise 0,1 SOL, 45 trades : +1,09 SOL si la vente passe en ~1 s, +0,49 en ~2 s, −0,51 en ~3 s. Tout dépend de la vitesse ; un relevé toutes les 2 s est trop lent.
- **Corrections d'analyses précédentes** : le pool vaut ~11,5 SOL à la graduation pour tous les tokens ; les « ~28 SOL » venaient d'un `ADD_LIQUIDITY` du créateur (29 tokens sur 42, ~1 min après en médiane), donc le filtre « gros pool à la graduation » était biaisé. `operator_launches.poolSol` est la dernière valeur relevée, pas celle de la graduation.

### 2026-12-09
- **Analyse d'un opérateur Meteora** (demande de l'utilisateur, lecture seule, scripts dans le scratchpad) : `BmPaFp…koh` (exécutant du 8/12) lance un token toutes les ~20 min sur la courbe Meteora DBC (config `5Hobdq…` : 11 SOL, 9 % de l'offre en vente, 89 % de la liquidité au créateur, 900 M de tokens restants pour `HMfHcR…`), achète 10,45 SOL dans le bloc de création, distribue le token à 101 portefeuilles qui font du volume, puis vend et retire la liquidité. 36 cycles le 8/12 : coupure médiane 21 min (8,5 à 51 min), environ 94 SOL de gain sur la liquidité. Exécutants successifs depuis le 27/11 (`7KSSDj`, `9rFByn`, `577u6W`, `wbn8ic`, `AWYFUri`, `BmPaFp`, puis `2FUeCW` le 9/12), reliés par des portefeuilles relais à une seule transaction.
- **Rejeu acheteur** (entrée 5 à 120 s après la création, objectifs ×1,15 à ×2, sortie forcée 10 à 20 min, glissement sur un pool de 11 SOL, frais) : environ ±3 % par cycle, 5 à 14 pertes totales sur 36. Conclusion partagée avec l'utilisateur : pas d'avantage pour l'acheteur sans signal de coupure.
- **Observation des usines à tokens** (demande de l'utilisateur : filtre + observation) : `src/operators/watch.js`, `config/operators.json`, `/operateur`, collections `operator_launches` et `operator_executors`. Le « filtre » est déjà assuré : le radar ne lit que pump.fun. Tests : 36/36 créations reconnues et 35/35 coupures retrouvées sur l'historique (durées identiques au rejeu) ; écoute réelle de 4 min : 2 créations DBC, 1 retenue (vrai lancement $GLITCH par le nouvel exécutant `2FUeCW…`, alerte 7 s après la création), aucune autre plateforme retenue.
- **Plusieurs usines, alertes limitées à l'opérateur de zMEMO** (choix de l'utilisateur) : écoute réelle de 30 min = 17 lancements par une dizaine de configs différentes (bénéficiaires et financeurs distincts, aucun lien direct trouvé avec zMEMO ; seul $GLITCH vient de lui, config `5Hobdq…`, nouvel exécutant `2FUeCW…`), 10 coupures dont 4 en moins de 3 min. Section `followed` de `config/operators.json` (configs et bénéficiaires ; nouvelle config d'un exécutant suivi apprise, document `__followed` d'`operator_executors`). Autres usines enregistrées en silence (`followed: false`, suivi en lot sans message). Seuil minimal de courbe 5 SOL (une config à 0,00009 SOL était retenue).
- **`/usines`, `/suivre_code`, `/oublier_code`** (demande de l'utilisateur : voir les usines actives au moment de la requête et lancer le suivi d'une usine au choix) : `factories()`, `followFactory()`, `unfollowFactory()` dans `src/operators/watch.js`, `formatFactories()`. Code d'usine = 8 premiers caractères de la config en minuscules. Suivre une usine envoie une alerte « suivi lancé » pour chacun de ses cycles en cours (puis ⏱️ et 🔴) ; l'oubli est gardé en base (`removedConfigs`, `removedClaimers`) et l'emporte sur `config/operators.json`. `maxExecutors` passé à 20. Testé avec une base en mémoire et un faux Telegram (liste, suivi, code inconnu, oubli, oubli de zMEMO gardé après redémarrage, re-suivi).
- **Retours de l'utilisateur sur `/usines`** : `/suivre_code` n'alerte plus que les **prochains** tokens (il attendait les nouveaux lancements, pas une alerte sur un token déjà à 16 min) ; tokens désignés par leur **adresse** au lieu du ticker ; cycles morts clos (vente sur la courbe sous 50 % du SOL max = 🔴 coupure ; prix immobile 30 min = ⚪ abandon, exclu des statistiques comme le délai dépassé) : des cycles de 65 à 106 min restaient « en cours ». Testé (base en mémoire, faux RPC) : vente à 12 min, abandon à 34 min, cycle vivant conservé ; historique toujours 36/36 et 35 coupures.
- **Analyse de l'usine `hz7rsxte`** (config `HZ7RsXte…`, demande de l'utilisateur, 21 tokens du 9/12 lus on-chain) : achète 95 % de sa courbe de 11,5 SOL, gradue vers 20 min (environ 65K $), puis retire la liquidité 2,1 min après la graduation en médiane (4,8 min quand au moins 20 acheteurs viennent, immédiatement sinon : 7 tokens sur 21), environ 0,3 min après le pic ; pic médian ×1,6 après la graduation quand des acheteurs viennent (max ×3,3) ; gain net 1,6 SOL par token en médiane, 43 SOL au total. Différent de zMEMO (99 % de la courbe, graduation immédiate, coupure ~21 min).
- **Coupures fausses corrigées, suivi on-chain après graduation** : DexScreener donnait une liquidité presque nulle pour les pools finaux DAMM v2, et le bot enregistrait la graduation comme une coupure (REVBTC « coupé » à 22,8 min, vraie coupure à 26,2 min). Le pool final est maintenant lu on-chain : adresse prise dans la transaction de migration (`MigrationDammV2`, compte 4 de l'instruction DBC), positions relevées sur un vrai pool (mints 168/200, coffres 232/264, liquidité 360, `sqrt_price` 456). Graduation vue en direct sur le WebSocket (alerte 🎓 pour les usines suivies), temps graduation → coupure et pic après graduation enregistrés (`afterMigMin`, `peakAfterMig`) et affichés. DexScreener retiré du module. Transactions de version 1 ignorées (elles faisaient échouer la recherche).
- **Paper trading** (demande de l'utilisateur : prendre des positions avec sortie à +20 %, papier d'abord ; mise 0,1 SOL, stop −15 %) : `src/operators/paper.js` (`PaperTrader`, collection `paper_trades`), `config/trading.json`, `/papier`. Signaux de `OperatorWatch` pour les usines suivies : `creation` (après l'alerte 🏭) et `graduation` (après 🎓) ; les deux stratégies tournent en parallèle (l'utilisateur demandait la différence ; il a remarqué que 2rzaqpgs naît vers 20K et rug vers 30K : elle gradue en ~1,5 min vers 25-26K). Relevé on-chain toutes les 2 s, remplissage au relevé suivant, impact de prix à produit constant, 1 % de frais par opération. Testé sur 5 scénarios (objectif, rug, stop, rug après le signal de vente, passage courbe → pool final). Le réel n'est pas codé : à faire après les résultats du papier (clé du portefeuille à mettre par l'utilisateur dans Railway, jamais par Claude).
- **Interface web React** (demande de l'utilisateur : suivre le déroulement des trades et l'historique) : `web/` (Vite + React 19, `npm run build` → `web/dist`, ignoré par git), `src/web/server.js` (node:http, API `/api/state` en mémoire, `/api/history`, `/api/trade/:id` avec la courbe), mot de passe `WEB_PASSWORD` (HTTP Basic, comparaison à temps constant), refus des chemins hors de `web/dist`. Le paper trading enregistre maintenant la courbe de chaque position (`series` : t, p en %, ph c/f/x ; sauvegardée toutes les 5 relevés). Testé en local sur une démo (401 sans mot de passe, pages, détail). À faire par l'utilisateur : `WEB_PASSWORD` et domaine public dans Railway ; vérifier que Railway lance bien `npm run build`.
- **Variantes du paper trading** (2026-12-12) : après 24 trades réels sur 2rzaqpgs (−0,568 SOL, 9 rugs ; chaque rug = retrait de toute la liquidité en une transaction, le stop ne peut pas jouer), rejeu des courbes : +10 % → −0,039 SOL, suiveur → −0,08, max 3 min → −0,09 ; aucune règle rentable (un rug coûte 5 à 10 gains). L'utilisateur trouve la stratégie non rentable ; recommandation : pas de réel, laisser tourner les variantes une semaine, revenir au radar. `paper.variants` (id, label, entry, takeProfitPct, stopLossPct, noGradMin, trailFrom/trail, notify) ; `_id` = `variant:mint` (les anciens trades ont variant = strategy) ; règles copiées sur le trade (`rules`). Interface : une couleur par variante (5 emplacements validés en sombre).
- **Sorties par paliers** (2026-12-12, demande de l'utilisateur : plus de stop −15 % ni de sortie +20 %, encaisser au fur et à mesure et suivre la hausse) : `ladder` [{at, sell}], `trailFrom`/`trail` sur la hausse du token (position entière, frais compris : `series.p`, `peakPct`), résultat réel dans `lastPct`/`pnlPct` (`realizedSol`, `tokensLeft`, `sells`), vente partielle au relevé suivant (`partial`). Rejeu sur 76 trades réels (38 tokens, 11/12–12/12) : règle +20/−15 −1,993 SOL ; paliers 25 % +5/+10/+15/+20 −0,979 ; moitié à +10 + sans grad 2 min −0,976 ; +10/−15 −1,015 : aucune rentable, ~9 à 14 tokens rug sans jamais monter. Limite : les courbes s'arrêtent à la vente de l'ancienne règle (+20 %). Anciennes positions sans `rules` : +20/−15 (`LEGACY`).
- **/suivies** : liste de toutes les usines suivies (`OperatorWatch.followedList`, `formatFollowed`) : configs suivies + configs vues des bénéficiaires suivis sur 7 j, activité, résultat papier par usine. Pas de `$or` dans la requête (deux requêtes, compatibles avec fakedb).
- **Usine 2rzaqpgs** (`2RzAqpGs…`, la plus active : 126 lancements en 2 jours) : l'utilisateur pensait qu'elle ne sortait jamais sous ×1,5 ; infirmé : sur 32 cycles mesurés après la correction, 18 sorties sous ×1,5 depuis la graduation ; vérifié on-chain sur 8 alertes (sorties ×1,03 à ×1,45).
- **Déploiement en retard** (résolu le soir, `/usines` répond) : le 2026-12-09 à 09:36, Railway faisait encore tourner la version d'avant `1c0d90b` (menu Telegram sans `/operateur`, `operator_launches` vide). Cause à vérifier dans Railway.

### 2026-12-08
- **Validation par recherche web de l'IA uniquement** (demande de l'utilisateur) : le quantique avait été validé 👑 par un titre BBC sans rapport (fait divers « jabbing him with keys »), rattaché par le mot « keys ». `validate()` n'utilise plus nos sources ; une narrative de fond validée par nos sources est rétrogradée (message ↩️, suivi de vague arrêté) puis revérifiée par recherche web (lien contrôlé). « keys » et « key » ajoutés à `fond.genericWords` (ignorés aussi comme mots principaux déjà enregistrés). Test (collection de test supprimée) : rétrogradation, suivi N14 arrêté, mesure sur « quantum » seul : présence 67 %, 2 vagues, 255 créateurs.

### 2026-12-07
- **Contrôle du lien actu ↔ tokens** (cas « stable » signalé par l'utilisateur : modèle de hype « this coin is stable, support Samsung / Google / GTA 7 » validé par une actu GTA 7). L'actu de la recherche web n'est retenue que si son lien (`link`) apparaît dans au moins `newsCheck.minLinkShare` (30 %) des tokens de la dernière heure ; sinon ❌ « actu écartée ». Rejoué : « stable » n'est plus confirmée (lien « Block0 fee » dans 0 % des tokens). Références de citation « 【…】 » retirées. Consigne IA sur les modèles de hype (l'IA classe encore « stable » en sujet : seul le contrôle sans IA l'arrête).
- **Mesure du quantique** (lecture seule) : 960 tokens, 615 créateurs en 48 h, vagues à 19,5 % (5/12 16:00), 15,8 % (6/12 07:30), 24,2 % (6/12 12:30). Copies au total comme la moyenne (×2 8,5 % contre 9,0 %), mais créées pendant une vague ≥ 15 % qui monte : 29 copies, 10,3 % ≥ ×10 (QBRO ×66 en 191 min, QRL ×48 en 150 min, QPANIC ×23 en 80 min) ; quand la vague retombe : 0 sur 62. Sur 49 h, seul le quantique a un profil de fond (présence 60 % des heures, 3 vagues) ; le reste est du vocabulaire générique.
- **Narratives de fond** (modèle validé par l'utilisateur : suivre une narrative qui reste d'actualité et relance des vagues, chercher les leaders de ses vagues, surveiller qui la détrône) : `src/narratives/fond.js` (`NarrativeFond`, collection `narrative_fond`, F1, F2...), appelé par le radar après chaque calcul ; `/fond` ; suivi en temps réel avec mots principaux (`core`, un seul suffit). Alertes du radar désactivées (`alert.enabled: false`). Critères (section `fond`) : sur 24 h, présence ≥ 30 % des heures (≥ 2 % des nouveaux tokens), ≥ 2 vagues (≥ 8 % puis retour sous 4 %), ≥ 150 créateurs, actu confirmée.
  - Mots principaux (`coreShare` 60 %, `coreMax` 2, `genericWords`) : sans eux le quantique était découpé en « qpanic », « realm », « technically » (le radar choisit les mots qui montent ; un mot toujours présent ne monte plus). Fusion des narratives qui partagent un mot principal.
  - Rejeu sans IA du 6/12 05:00-17:00 UTC (actu supposée, faux Telegram, collection de test supprimée) : quantique 👑 n°1 à 07:30 (95 % des heures, 309 créateurs) ; 🌊 vague 1 à 07:30 ($QRL créé à 07:28, ×48 ; $FEPE 07:38, ×19), pause à 08:00 ; vague 2 à 12:00 ($QPANIC 12:05 ×23, $QBRO 12:20 ×66 envoyés à leur création), pause à 13:00 ; vague 3 à 15:30 (déclinaison « quantum-safe »), pause à 16:00.
- **Signes précoces des leaders** (lecture seule, 478 copies quantiques) : un token de la narrative à ×5 dès 30 min refait ×2 dans 40 % des cas (×5 dans 20 %), contre 12 % et 2 % pour les autres tokens ; mais 90 % finissent sous ce prix d'entrée (médiane ×0,10). Petit échantillon (10 tokens) : pas encore d'alerte « leader ».

### 2026-12-06
- **Concentration de l'attention + validation par une actu** (remarque de l'utilisateur : plusieurs narratives toutes les 15 min, c'est du bruit ; chaque narrative doit être expliquée par une actu).
  - Trois niveaux : 🌱 en formation (visible dans `/narratives`, jamais alertée) ; ⏳ concentrée (section `confirm` : sur 60 min, ≥ 8 créateurs différents et ≥ 2 % de TOUS les nouveaux tokens pump.fun, pas en net déclin, née il y a moins de 3 h) ; 🔥 confirmée = concentrée ET une actu l'explique.
  - Actu (section `newsCheck`) : d'abord nos sujets des 48 h jugés liés par l'IA ; sinon recherche web par l'IA (`GroqClient.searchJson`, outil `browser_search`, ~7 000 tokens en 120b, ~25 000 en 20b) : événement de moins de 14 jours portant sur la même chose précise (champ `link` obligatoire ; les actus générales crypto/pump.fun ne comptent pas). Cache 6 h dans `narrative_checks`, au plus 15 recherches par jour. Sans actu : ❌ non validée, pas d'alerte.
  - Une narrative = un signal : identifiant `nid` repris si même sujet ou ≥ 30 % de tokens en commun (`mergeMintOverlap`) avec un signal des 24 h ; fusion aussi dans un même calcul. Une seule alerte par narrative, au plus 3 suivis actifs (`confirm.maxActive`) et 8 alertes par jour. Les concentrées non confirmées sont enregistrées (signal `confirmed: false`) pour comparer.
  - Élan : « active » si au moins 2 tokens sur 30 min et au moins la moitié de la demi-heure d'avant (🔼 / ➡️ / 🔽) ; avec « en accélération » stricte, une narrative réelle (quantique) ne passait qu'un calcul.
  - Calibration sans IA sur 10 h (234 à 607 nouveaux tokens par heure) : 8 narratives concentrées (Claude, bitcoin, quantique, Samsung...), environ une par heure, contre des dizaines de thèmes avant ; l'IA et l'actu en écartent encore.
  - Test avec IA (12:42 UTC) : « Quantum Bro » concentrée ; la 1re recherche web l'avait validée avec une actu sans rapport (frais Block0 de pump.fun) → consigne resserrée (même chose précise + champ `link`). Test des signaux (faux client, collections de test supprimées) : doublon fusionné (1 signal), 1 alerte, rien de plus au calcul suivant, aucune alerte quand 3 suivis sont actifs.
  - `npm run narratives:results` groupe maintenant par 🔥 confirmées / ⏳ concentrées sans actu (anciens signaux à part).
- **Suivi en temps réel des narratives alertées** (demande de l'utilisateur : repérer à la main les nouveaux tokens d'une narrative est trop difficile).
  - `src/narratives/live.js` (`NarrativeLive`) : chaque alerte démarre un suivi `N<n>` (collection `narrative_watches`, compteur `__seq`) ; une narrative déjà suivie garde son identifiant. Les suivis actifs sont rechargés au redémarrage.
  - Le collecteur émet maintenant `described` ({ mint, description }) quand les métadonnées arrivent (ou échouent). Un nouveau token est évalué à ce moment, ou après `live.descWaitSec` (20 s) ; il fait partie de la narrative s'il contient au moins 2 de ses mots (nom, ticker, description).
  - Message : identifiant, sujet, ticker, nom, âge en secondes, description, adresse, lien pump.fun, `/stop_N3`. Limite `live.maxPerHour` (30) par suivi ; arrêt automatique après `live.maxHours` (6 h) avec un message ⏹️.
  - Commandes : `/suivis`, `/stop_N3`, `/stop N3`, `/stop all` (menu Telegram mis à jour).
  - Test (faux client, collection de test supprimée) : 3 copies « Quantum Panic » envoyées sur 3, 6 tokens sans rapport ignorés (dont « woke up on the seabed ») ; commandes OK ; plus rien envoyé après arrêt.
- **Radar plus rapide + suivi du leader et des copies** (demande de l'utilisateur).
  - Nouvelle fenêtre de 30 min (4 tokens, 3 créateurs, ×6) ; seuils d'alerte abaissés à 4 tokens et 3 créateurs (toujours : née il y a moins de 2 h et en accélération).
  - Signaux enregistrés dans `narrative_signals` (60 jours) : chaque thème aux seuils, une fois par thème toutes les 6 h (`lastSignalAt`), jeune ou tardif, alerté ou non, avec instantané du leader (maxX, lastX au signal).
  - `npm run narratives:results` (scripts/narrative-results.js, lecture seule) : stratégie A leader (nouveau sommet après le signal, multiple actuel ; prise de profit comptée seulement si le maximum après signal est connu, donc estimation prudente) et stratégie B copies low cap (tokens du thème créés dans les 6 h après le signal, achetés à la création, comme `npm run study`). Groupes : jeunes / tardifs / historique (`--history`).
  - Premiers chiffres (historique, 47 thèmes repérés en 2 jours avec l'ancienne règle sur les noms, 295 copies, beaucoup encore en cours) : copies ×2 8 % (moyenne de tous les tokens 9,2 %), ×5 4 %, ×10 2 % ; 1 $ par copie : garder -3,9 %, vendre à ×5 +7,1 %, vendre à ×10 +5,6 %. Résultat porté par 2 ou 3 gros gagnants (×58, ×48) : très fragile, à revoir avec les vrais signaux.
  - Test : faux client et collections de test (supprimées) ; signal tardif « quantum » enregistré avec son leader $QPANIC, non alerté, pas de doublon au second passage.
- **Radar : seulement les narratives naissantes** (décision de l'utilisateur après observation : les tokens d'une narrative de plus de 6 h ont déjà dumpé).
  - Données : sur 308 tokens ×2+ suivis depuis 6 h, 56 % font leur sommet en moins de 5 min, 71 % en moins de 15 min ; 46 % seulement sont encore à plus de la moitié de leur sommet. Les tokens tardifs d'une narrative font ×2 moins souvent que la moyenne (9,2 %) : quantum 7 %, encryption 4 %, openai 2 % ; « chuchu » : 50 % entre 1 h et 6 h, 0 % après 6 h. Limite : étude lancée le 2026-12-06 vers 09 h 50 UTC.
  - Âge de la vague (`waveGapMin` 120) et élan (`momentumMin` 30, `minRecentTokens` 2). Alerte seulement si née il y a moins de `alert.maxAgeMin` (120 min) et en accélération. Affichage : 🌱 / 🍂, 3 derniers tokens avec leur âge, 🏆 meilleur jusqu'ici. Un token appartient au thème s'il contient au moins 2 de ses mots (sinon « woke up on the seabed » relançait la vague « quantum »).
  - Signatures d'outils longues écartées : même description sous au moins 3 noms différents, noms différents au moins la moitié des copies (`boilerplateMinNames`, `boilerplateNameRatio`).
  - Verdict IA rendu stable : le booléen « clear » puis un sujet libre donnaient des réponses contradictoires d'un passage à l'autre. Maintenant classement `kind` (topic / hype / tool / mixed) avec la part des tokens de chaque description ; gardé si topic et descriptions sur le sujet ≥ `minSubjectShare` (50 %) des tokens. Raisonnement « medium » pour le radar (option `reasoningEffort` ajoutée à `GroqClient.jsonCompletion`, l'analyse des actus reste en « low »). La température 0 dégradait le petit modèle : non utilisée. Test : 5 passages identiques (quantum 98 %, Samsung 83 % gardés ; outil de lancement écarté).
  - Titre de l'alerte = sujet trouvé par l'IA (ex. « Quantum computers »), mots repérés entre parenthèses.
- **Idée à explorer (discussion avec l'utilisateur)** : prévoir les narratives 2 à 3 jours avant. Avis : l'actu chaude ne donne que des minutes d'avance (les créateurs pump.fun réagissent vite) ; le vrai levier est (1) le calendrier d'événements prévus, (2) une attention qui monte sur plusieurs jours (Wikipedia, Reddit, Google Trends, nos actus) alors qu'il y a encore peu de tokens. Première étape proposée : mesurer sur nos données le délai entre la première actu d'un sujet et sa vague de tokens.
- **Radar fondé sur les descriptions** (demande de l'utilisateur : supprimer les narratives vides comme « bitnut » ou « 2o2t » ; la narrative doit être définie par la description des tokens).
  - Constat sur 6 h : 52 % des tokens ont une description, reçue environ 5 s après la création ; beaucoup sont des signatures d'outils (« Launched on discord.gg/uxento » 103 fois, « Deployed using » 34, « memes from » 15).
  - Seuls les tokens avec une vraie description comptent (`minDescWords` = 4 mots significatifs, liens, domaines et @pseudos retirés, mots vides anglais et mots de hype ignorés).
  - Mots d'un token = description + nom + ticker. Un thème ne compte que les tokens de son mot principal : les mots rattachés ne sont plus que des alias (avant, ils collaient des tokens sans rapport, ex. « stable (mil, stars, support, three) »).
  - L'IA reçoit jusqu'à `maxCandidates` (15) thèmes avec leurs descriptions distinctes et répond `clear` : thème gardé seulement si clear et confiance non « low ». Sans IA, rien n'est affiché ni alerté. `npm run narratives` montre les thèmes écartés et la raison.
  - Test réel : 1 narrative gardée, « encryption » (peur que les ordinateurs quantiques cassent Bitcoin, 50 tokens, 45 créateurs, 2 actus liées) ; 4 écartées (stable, risk, buys, zero). Faux client : 1 alerte puis 0 au second passage.
- **Analyse IA des actus en pause** (décision de l'utilisateur : se concentrer sur le radar de narratives). Réglage `ai.enabled: false` dans `config/scoring.json` (remettre `true` pour la relancer). La collecte des actus continue : le radar s'en sert pour les actus liées. Sans analyse, pas de sujet chaud, donc pas d'alerte de matching ni de témoin.
- **Radar : grand modèle d'abord, petit en secours.** `aiModel` = `openai/gpt-oss-120b` (reconnaît mieux les personnalités), `aiFallbackModel` = `openai/gpt-oss-20b`. Après un refus de quota (429), le grand modèle est sauté pendant 15 min. Test : 8 thèmes, 8 résumés.
- **Radar de narratives : description des tokens et résumé IA** (demande de l'utilisateur).
  - Chaque token affiché dans une alerte 🧭 ou /narratives montre sa description pump.fun (📝, 140 caractères, liens retirés).
  - 🧠 Résumé IA de la narrative (1 ou 2 phrases : à quoi elle fait référence, pourquoi maintenant), à partir des noms, descriptions et titres d'actus. Indice de confiance : « déduit des noms » ou « hypothèse » si ce n'est pas écrit noir sur blanc.
  - Un seul appel Groq groupé par calcul, uniquement pour les nouveaux thèmes (cache de 2 h par thème) : environ 4 appels par heure au plus.
  - (remplacé plus haut : grand modèle puis secours) Modèle à part, `openai/gpt-oss-20b` (`aiModel` dans `config/narratives.json`) : les quotas Groq sont par modèle, donc le résumé ne dépend pas du quota de l'analyse des actus (épuisé, voir ci-dessous). Testé sur les vraies données : 10 résumés corrects ; limite constatée, le petit modèle ne reconnaît pas toujours les personnalités (« toly » = Anatoly Yakovenko, cofondateur de Solana, non identifié).
  - L'IA choisit aussi les actus vraiment liées (fini « open » rattaché à « GTA Open World ») ; sans IA, on garde les 2 premières trouvées par mot-clé.
  - **Constat** : le quota Groq de **200 000 tokens par jour** est atteint (199 264 utilisés à 03 h 42 UTC). Le client ne surveille que les requêtes par jour et les tokens par minute ; depuis l'assouplissement des seuils, l'analyse consomme tout le quota quotidien. Quand il est épuisé, le résumé IA est simplement absent.
- **Radar de narratives** (demande de l'utilisateur : repérer les narratives avant qu'elles se forment). Toutes les 15 min, le bot compare la fréquence de chaque mot des noms et tickers des nouveaux tokens pump.fun sur 1 h et 6 h à celle des 24 h d'avant.
  - Un thème doit venir de plusieurs **créateurs différents** (anti-spam d'un seul créateur) ; les mots qui désignent les mêmes tokens sont regroupés (ex. « open (openai) »).
  - Pour chaque thème : tokens échangés, nombre de ×2 et ×5 (depuis `token_study`), achats sur 5 min, 3 meilleurs tokens avec adresse, et actus liées des dernières 24 h (mots spécifiques seulement).
  - **Alerte Telegram** si au moins 8 tokens, 6 créateurs et ×6 ; une fois par thème toutes les 6 h, 3 alertes par heure au plus. Historique dans la collection `narratives` (14 jours).
  - Commande **/narratives**, script **`npm run narratives`** (lecture seule), option `--no-narratives`. Réglages : `config/narratives.json`.
  - **Tests** : sur les vraies données, 8 thèmes en 4,7 s (qcat, open/openai, chuchu, pig, toly, chicken, mousetronauts, qbag) ; faux client Telegram : 3 alertes puis 0 au second passage, /narratives découpé en 2 messages ; collection `narratives_test` supprimée.
  - **Au premier démarrage sur Railway**, jusqu'à 3 alertes de narratives arriveront environ 30 s après le lancement.
- **Étude de tous les nouveaux tokens pump.fun** (demande de l'utilisateur). But : savoir quelle part des tokens fait ×2, ×5, ×10, ×100, ×1000, avec quelles caractéristiques, et ce que donnerait 1 $ misé sur chacun de 100 nouveaux tokens. Prépare un paper trading.
  - **Suivi** : chaque token pump.fun enregistré est suivi (collection `token_study`, 30 jours). Les tokens letsbonk.fun (pool `bonk`, environ 3,5 %) sont exclus.
    - Multiple = market cap en SOL (prix DexScreener × 1 milliard) / market cap en SOL à la création (après l'achat du créateur).
    - Fréquence des relevés : 1 min jusqu'à 15 min, 3 min jusqu'à 1 h, 10 min jusqu'à 6 h, 30 min jusqu'à 24 h, puis 2 h jusqu'à 7 jours pour les tokens ayant fait ×10.
    - Données relevées : instantanés à 1, 2, 3, 5, 10, 15, 30, 60, 180, 360 et 1 440 min ; holders à 5 et 30 min (Helius, 20 plus gros comptes, donc nombre exact jusqu'à 19) ; maximum ; minimum avant le maximum ; délai pour chaque palier ; réseaux sociaux ; migration.
    - Fin du suivi : mort (aucun échange depuis 1 h et sous le prix de création), jamais échangé après 30 min, ou fin de suivi.
  - **Rapport `npm run study`** :
    - taux par palier pour deux entrées (création, optimiste ; première cote DexScreener vers 1 min, plus réaliste), avec la probabilité d'au moins un cas sur 100 tokens ;
    - stratégies à 1 $ par token (garder, vendre à ×2, ×5, ×10 ou ×100) avec frais (`--fee` 2,5 % et `--txcost` 0,01 $ par défaut) ;
    - caractéristiques des ×10 comparées aux autres, et taux de ×10 selon les premiers signes.
  - **Données DexScreener corrigées** :
    - seules les paires cotées en SOL ou en dollars sont gardées : certaines paires étaient cotées contre un autre memecoin ou en USDC, ce qui donnait un multiple de ×22 millions. Ce filtre profite aussi au matching ;
    - sur la bonding curve, un prix sous le plancher (27,95 SOL de market cap) est impossible : il est ramené au plancher et compté (`floorFixes`, environ 20 % des tokens d'un échantillon) ;
    - au-delà de ×100 000, la donnée est ignorée.
  - **Charge estimée** : environ 360 tokens pump.fun par heure, une dizaine de requêtes DexScreener par minute (sur 300 autorisées) et environ 400 appels Helius par heure.
  - Option `--no-study`.
  - **Tests** : collection `token_study_test` sur 56 vrais tokens (inscription, relevés, holders, instantanés, rapport), puis supprimée.
  - **À savoir** : sur la bonding curve, un token abandonné revient au prix plancher, que l'on peut récupérer en revendant. Acheter à la création coûte donc surtout des frais quand le token meurt ; acheter plus haut coûte plus. Les paliers rares (×100, ×1000) demanderont des semaines de données.

### 2026-12-05
- **Seuils assouplis** (accord de l'utilisateur) : `ai.minVirality` 5 → 2, `watch.minTotal` 50 → 40, `ai.hotThreshold` 70 → 60. Constat avant le changement : le bot tournait bien (376 tokens et 77 articles par heure) mais le matching était à l'arrêt depuis le matin, car aucun sujet n'atteignait 50/100 ; `/recap` affichait toujours les mêmes 9 candidats. Attendu : environ 190 sujets analysés par jour (environ 35 requêtes Groq de plus), plus de sujets surveillés, et des alertes possibles.
- **Commandes Telegram** (demande de l'utilisateur) :
  - `/recap [heures]` (24 h par défaut, 1 à 168) : matchs suivis, alertés 🎯 ou témoins 👀. Pour chacun : token, score, verdict IA, sujet, market cap de départ, multiple actuel, maximum, âge, et **adresse du token** (copiable d'un appui). Découpé en plusieurs messages si la liste est longue, 40 matchs au plus ;
  - `/help` : aide.
  Lecture par attente longue `getUpdates` dans le bot (`src/telegram/commands.js`). Seul le chat `TELEGRAM_CHAT_ID` est servi, et les commandes de plus de 2 min (bot arrêté) sont ignorées. Menu « / » enregistré au démarrage. **Ne jamais appeler `getUpdates` en local** : ça volerait les commandes au bot de Railway (409). `npm run results` affiche aussi l'adresse de chaque token suivi.
- Test : faux client, vraie base. Récap et aide envoyés ; autre chat et message trop vieux ignorés ; 60 faux matchs découpés en 3 messages.
- Observation : premier témoin réel, `$Doge` « Libdogecoin » rattaché au sujet Clinton / Musk « Muskrats » avec un verdict IA « yes ». Lien discutable (DOGE renvoie au département de Musk) : à surveiller sur d'autres cas avant d'ajuster le prompt de vérification.
- **Correctif : reconnexion PumpPortal bloquée.** Sur Railway, après une déconnexion à 02:18:54 UTC, la nouvelle connexion n'a ni réussi ni échoué : plus aucun token enregistré, sans autre message. Le code ne surveillait le silence qu'une fois la connexion ouverte. Maintenant :
  - une connexion sans réponse après 15 s est abandonnée et retentée ;
  - une connexion silencieuse depuis 90 s est abandonnée sans attendre son événement de fermeture (qui peut ne jamais arriver) ;
  - le retour est signalé (`NOTE PumpPortal reconnecté après X s de coupure`) et la coupure est enregistrée dans `collector_gaps` ;
  - les échecs répétés ne sont signalés qu'au 1er puis tous les 5.
  Même garde-fou pour Bluesky Jetstream : une minute sans message entraîne une reconnexion. Testé avec un faux serveur qui ne répond jamais, puis bascule vers le vrai PumpPortal.
- **Déploiement sur Railway** par l'utilisateur (service `track_meme` relié à GitHub, à côté du service MongoDB). Démarrage vérifié (ligne NOTE dans les Deploy Logs) et écritures en base vérifiées. L'avertissement `npm warn config production` au démarrage vient de Railway et est sans effet. Plus aucun bot local.
- **Étape 6 : suivi des résultats.** Collection `tracking` (conservée 90 jours). Deux types de suivi :
  - **alerte** : chaque token alerté ;
  - **témoin** : le meilleur candidat non éliminé de chaque sujet surveillé, alerté ou non, s'il a au moins 30/100 et 5 achats sur 5 min. Il sert à mesurer ce que les seuils laissent passer.
  Le market cap est relevé toutes les 5 min pendant 24 h : points de contrôle à +15 min, +1 h, +6 h et +24 h (multiple par rapport au départ), plus le maximum et le minimum observés. Un token disparu de DexScreener garde son dernier market cap connu (marqué `stale`). Pour les alertes reçues, réponse Telegram silencieuse à +1 h et +6 h (multiple actuel et maximum), jamais en double ni avec plus d'une heure de retard. Nouveau script `npm run results` : médianes, part en hausse, ×2, divisé par 2, maximum ×2, ×5, ×10, pour les alertes et pour les témoins par tranche de score, sujet chaud ou non et verdict IA. Réglages dans la section `tracking` de `config/matching.json`.
- Tests : suivi d'un vrai token (alerte et témoin), départ simulé 70 min plus tôt avec un market cap de départ divisé par 2. Points de contrôle `m15` et `h1` à ×2, un seul message de suivi en réponse à l'alerte (faux client), pas de doublon au passage suivant, bilan correct. Documents de test supprimés.
- L'utilisateur a relancé `npm start` avec les étapes 4 et 5 ; l'étape 6 demande une nouvelle relance.
- **Logs allégés** (demande de l'utilisateur : la console saturait). Niveaux `info` < `notice` < `warn` < `error` dans `src/lib/logger.js`, réglés par `LOG_LEVEL` (par défaut `notice`). Par défaut : seulement les problèmes, la ligne de démarrage, les alertes 🎯 et leur envoi Telegram. Stats chaque minute, titres des sujets, tokens liés : uniquement avec `--verbose` ou `LOG_LEVEL=info`. Le dry-run affiche toujours tout. Une source d'actus en panne n'est signalée qu'au début, puis rappelée toutes les 30 min, avec un message quand elle revient.
- **Étape 5 : alertes Telegram.** Les alertes `pending_send` sont envoyées toutes les 10 s, et tout de suite quand le matcher en crée une. Réservation atomique (`pending_send` → `sending` → `sent`), donc pas de double envoi même avec deux processus. Une alerte de plus de 10 min n'est plus envoyée (`expired`, marché périmé). Échecs : 3 tentatives, abandon immédiat sur 400/403 (`failed`, `lastError`). Message HTML : token, score, actu (titre, résumé, âge, lien vers l'article), marché 5 min, sécurité, correspondance, verdict IA, adresse et liens pump.fun, DexScreener et RugCheck, mention « pas un conseil d'achat ». Options `--no-telegram`. Réglages dans la section `telegram` de `config/matching.json`. Nouveau script `npm run telegram:test` (aperçu, envoi avec `--send`).
- Correctif étape 4 : le meilleur candidat au score final est toujours contrôlé (sécurité et IA), même s'il n'était pas dans la première sélection, et aucune alerte ne part sans contrôle de sécurité. Découvert sur l'aperçu : `$GTA 6`, très actif mais moins bien correspondant, n'avait pas été vérifié.
- Les alertes contiennent maintenant le lien d'un article, les sources et l'heure de l'actu. La liquidité n'est affichée qu'après migration (DexScreener renvoie 0 sur la bonding curve).
- Tests : aperçu construit sur un vrai token, envoi, expiration et échec testés sur la base avec un faux client Telegram (documents de test supprimés). Aucun message réel envoyé : à faire par l'utilisateur avec `npm run telegram:test -- --send`.
- **Étape 4 : matching et sélection.** Pour chaque sujet analysé (score ≥ 50, moins de 6 h, non sensible, 20 au plus), toutes les 30 s : recherche des tokens des 48 dernières heures (ticker exact +40, dé-leet +25, nom exact +30, mots du nom pondérés par leur rareté, description seulement en complément), puis marché DexScreener, sécurité (RugCheck, holders Helius, créateur) et vérification IA sur les 10 plus actifs. Score final /100 : correspondance 30, achats 5 min 25, accélération 20, holders 15, ratio achats/ventes et réseaux 10. Éliminations : danger RugCheck, top 10 > 30 %, créateur > 15 %, créateur ≥ 10 tokens en 48 h, verdict IA « no », token créé plus de 2 h avant l'actu (sauf ticker exact actif). Alerte (collection `alerts`, statut `pending_send`) si le sujet est chaud, le meilleur candidat ≥ 60/100 avec au moins 20 achats sur 5 min et un verdict yes ou uncertain ; une alerte au plus par sujet toutes les 30 min. Le token alerté perd son `expireAt`.
- Réactivité : chaque nouveau token est comparé aux sujets surveillés (index inverse), et le sujet est réévalué 1 min plus tard (le temps que DexScreener l'indexe). Un sujet qui devient chaud est évalué tout de suite (`onHot`).
- Le collecteur de tokens enregistre maintenant `initialBuy` (tokens achetés par le créateur) et `bondingCurveKey`, et émet un événement `inserted`. Option `--no-match`. Nouveau script `npm run match:test`.
- Tests : recherche en environ 300 ms par sujet ; aucun token ne correspond aux sujets réels de la nuit (aucun sujet chaud). Chaîne complète testée sur un sujet fictif (`--terms=gta6,fomo,qproof`) : DexScreener, RugCheck, Helius, créateur et vérification IA OK (6 s pour le sujet). Cycle du matcher et création d'alerte testés sans écriture ; écriture des candidats testée sur la base avec un document supprimé ensuite. Pas de second collecteur lancé.
- Bot relancé avec l'IA par l'utilisateur à 02:03 : vérifié en base. 7 sujets analysés, 2 requêtes Groq, aucun doublon, collecte des tokens toujours active (83 par heure la nuit).
- Prompt resserré : tickers littéraux uniquement, pas de mélanges inventés (`CHIPCRASH`, `QUARTERQ`), 3 bons valent mieux que 8 faibles. Résultat : `F16`, `HORMUZ`, `BOLTON`, `SPIDERVERSE`, `NVDA`. Quelques mélanges subsistent (`GPUCRASH`). Les sujets sensibles reçoivent une liste vide. Actif au prochain redémarrage.
- **Étape 3 : analyse IA (Groq).** Lots de 6 sujets par requête en JSON à schéma strict (`reasoning_effort: low`). Seuls les sujets de viralité ≥ 5 et de moins de 6 h sont analysés. Scores IA : mème /30, symbole /15, figure connue /10, plus `sensible`, tickers, noms, mots-clés et résumé en français. Score final /100 ; « chaud » si ≥ 70 et non sensible. Fusion des doublons : l'IA compare chaque sujet aux 15 sujets récents déjà analysés et les doublons sont fusionnés (termes, sources, signaux, articles). Nouvelle analyse quand un titre Google Trends est remplacé par un vrai titre (2 analyses maximum par sujet). Respect des limites Groq et budget quotidien. Option `--no-ai`. Nouveau script `npm run ai:test`.
- Tests : 18 sujets réels analysés (3 requêtes, environ 6 600 tokens), intégration validée en dry-run, fusion de doublons vérifiée en mémoire. Pas de test en écriture sur la base, car `npm start` tournait déjà et deux collecteurs sur la même base créeraient des sujets en double.
- Affichage : les logs et `npm run stories` montrent le score /100, les tickers et le résumé.
- **Étape 2 : collecte des actus.** 16 sources dans `config/sources.json`. Collections `articles` (TTL de 3 jours) et `stories` (TTL de 7 jours, `aiStatus: pending`). Regroupement par sujet, scores de fraîcheur et de viralité recalculés chaque minute, buzz Bluesky en direct. Scripts `npm run news`, `news:dry` et `stories`. `npm start` lance maintenant les tokens et les actus.
- Correctifs du regroupement : un terme commun doit venir du titre de l'article et des titres du sujet ; les rubriques Google News partagent un même identifiant ; une republication du même titre par la même source n'est plus recomptée.
- Performances : écritures groupées par interrogation de source (≈ 3 requêtes au lieu d'une par article).
- La vitesse de publication utilise l'heure de publication des articles, et non l'heure de récupération.
- Test : premier passage en 43 s, redémarrage sans doublons (sujets rechargés depuis la base). Données de test des premiers essais (148 articles, 138 sujets incomplets) effacées. Les tokens n'ont pas été touchés.
- Reddit abandonné pour l'instant (création d'app impossible, API et RSS bloqués sans app). Ajout des tendances Bluesky comme source, testées OK. Test des sources : 21 OK, 0 échec.
- MongoDB passé d'Atlas à **Railway** : `.env.example`, README et commentaires mis à jour. Connexion testée.
- Test des sources : Helius testé sur un token pump.fun récent au lieu de BONK (trop de holders). Résultat : 20 OK, 0 échec.
- Étape 1 testée sur la vraie base : 14 tokens enregistrés en environ 1,5 min, 93 % de métadonnées OK, index créés (dont le TTL).
- Correctif : un token sans `uri` a désormais le statut `none` (et non `failed`).
- Correctif : le rythme affiché par `[stats]` et `npm run stats` tient compte de la durée réelle des données.
- Création de ce fichier `agent.md`.

### 2026-12-04
- Étape 1 : collecteur PumpPortal (reconnexion, coupures enregistrées dans `collector_gaps`), métadonnées IPFS, normalisation, index MongoDB avec TTL de 48 h, mode `--dry-run` et script de statistiques.
- Étape 0 : création du projet (`package.json`, `.env.example`, `.gitignore`, README) et script `test-sources.js`. Sources validées, CNN et CoinDesk retirés.
