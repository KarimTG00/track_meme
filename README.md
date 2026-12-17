# track_meme

Bot qui repère les actus chaudes, les fait analyser par une IA (Groq), retrouve les memecoins pump.fun associés et envoie le meilleur sur Telegram.

## Étape 0 : configuration

```powershell
npm install
Copy-Item .env.example .env
```

Remplis ensuite `.env` :

| Variable | Où l'obtenir |
|---|---|
| `GROQ_API_KEY` | console.groq.com > API Keys |
| `MONGODB_URI` | Railway > service MongoDB > Variables > `MONGO_PUBLIC_URL` (URL publique) |
| `TELEGRAM_BOT_TOKEN` | Telegram : @BotFather > `/newbot` |
| `TELEGRAM_CHAT_ID` | Envoie un message à ton bot, lance le test : il affiche ton chat id |
| `REDDIT_CLIENT_ID` / `REDDIT_CLIENT_SECRET` | Optionnel, plus tard : reddit.com/prefs/apps > create app > type **script** |
| `HELIUS_API_KEY` | helius.dev, offre gratuite |

Puis :

```powershell
npm run test:sources
```

`npm run test:sources:free` teste seulement les sources sans clé. `node scripts/test-sources.js --send-telegram` envoie en plus un message de test.

## Lancer le bot

```powershell
npm start             # tokens + actus + analyse IA, enregistrés dans MongoDB (Railway, MONGODB_URI requis)
npm run tokens        # seulement les tokens (étape 1)
npm run news          # seulement les actus (étape 2)
npm run collect:dry   # tokens sans base, affichage console
npm run news:dry      # actus sans base : affiche les sujets créés et les regroupements
npm run stats         # bilan des tokens : volume/heure, métadonnées, clones, trous de collecte
npm run stories       # meilleurs sujets d'actu et détail des scores (-- --detail, -- --analyzed)
npm run ai:test       # analyse IA de vrais sujets SANS rien enregistrer (-- --limit 30 --all)
npm run match:test    # matching de vrais sujets SANS rien enregistrer (-- --all --hours 12, -- --terms=mot1,mot2, -- --no-verify)
npm run telegram:test # aperçu d'une alerte (-- --send pour l'envoyer sur Telegram)
npm run results       # bilan des résultats des alertes et des témoins (-- --days 30 --list 30)
npm run study         # étude de tous les nouveaux tokens : taux ×2 à ×1000, stratégies à 1 $, caractéristiques (-- --days 7 --fee 2.5 --txcost 0.01)
npm run narratives    # radar de narratives en lecture seule : narratives en formation, concentrées et confirmées et historique (-- --days 7)
```

Options de `npm start` : `-- --no-ai` (sans IA), `-- --no-buzz` (sans comptage Bluesky en direct), `-- --no-match` (sans matching), `-- --no-telegram` (alertes enregistrées mais pas envoyées), `-- --verbose` (tous les logs).

**Logs** : par défaut, la console n'affiche que les problèmes (source en échec, reconnexion, erreur), le démarrage et les alertes. Une source en panne n'est signalée qu'une fois, puis rappelée toutes les 30 min. Pour tout voir (stats chaque minute, meilleurs sujets, candidats) : `npm start -- --verbose`, ou `LOG_LEVEL=info` dans `.env`. Les modes `--dry-run` affichent toujours tout.

⚠️ Ne lance pas deux collecteurs d'actus sur la même base en même temps : chacun créerait ses propres sujets, donc des doublons.

## Étape 1 : collecte des tokens

- Collection `tokens` : un document par token (ticker, nom normalisés, mots-clés, créateur, métadonnées IPFS).
- Suppression automatique après 48 h via un index TTL sur `expireAt`. Pour garder un token (candidat d'une actu), on retire `expireAt`.
- Reconnexion automatique avec délai croissant, et reconnexion forcée après 90 s sans message.
- Collection `collector_gaps` : chaque période déconnectée, donc les tokens potentiellement manqués.
- Au redémarrage, les métadonnées restées en attente sont reprises.

## Étape 2 : collecte des actus

- Sources et fréquences dans `config/sources.json` (`"enabled": false` pour en couper une).
- Collection `articles` (supprimés après 3 jours) : un document par article, dédoublonné.
- Collection `stories` (supprimées 7 jours après la dernière activité) : les articles regroupés par sujet.
- Scores recalculés chaque minute (barème dans `config/scoring.json`) :
  - **Fraîcheur /20** : 20 pendant 30 min, puis baisse jusqu'à 0 à 6 h.
  - **Viralité /25** : nombre de sources, vitesse de publication, trafic Google Trends, articles liés Google News, posts des tendances Bluesky, mentions en direct sur Bluesky (15 dernières minutes), score Hacker News.
- Les autres critères (potentiel mème, symbole, figure connue) viennent de l'IA (étape 3).

## Étape 3 : analyse IA (Groq)

> **En pause depuis le 2026-12-06** (`"enabled": false` dans la section `ai` de `config/scoring.json`) : le projet se concentre sur le radar de narratives. Sans cette analyse, le matching ne produit plus d'alerte. Remettre `true` et redéployer pour la relancer.

- Toutes les 20 s, les sujets en attente qui ont **viralité ≥ 2** et **moins de 6 h** sont envoyés à Groq, par **lots de 6**.
- L'IA renvoie, en JSON : **mème /30**, **symbole /15**, **figure connue /10**, `sensible` (décès, violence…), **tickers**, **noms**, **mots-clés** et un résumé en français.
- **Score final /100** = fraîcheur /20 + viralité /25 + mème /30 + symbole /15 + figure /10. Un sujet est **chaud** à partir de 60, sauf s'il est sensible.
- **Doublons** : l'IA compare chaque sujet aux sujets récents déjà analysés. Un doublon est fusionné dans le sujet existant.
- **Limites Groq** (compte gratuit) : 1 000 requêtes par jour et 8 000 tokens par minute. Le bot s'arrête à 900 requêtes par jour (`ai.dailyRequestBudget`) et attend quand la limite par minute approche. L'usage est compté dans la collection `ai_usage`.
- Tous les réglages sont dans la section `ai` de `config/scoring.json`, et le prompt dans `src/ai/prompt.js`.

## Étape 4 : matching et sélection

- **Sujets surveillés** : analysés par l'IA, score ≥ 40, moins de 6 h, non sensibles (20 au plus). Réévalués toutes les 30 s, tout de suite quand un sujet devient chaud, et 1 min après la création d'un token qui leur correspond.
- **Recherche** dans les tokens des 48 dernières heures : ticker exact (+40), ticker proche dé-leet (+25), nom exact (+30), mots du nom pondérés par leur rareté, mots de la description en complément seulement.
- **Marché** : DexScreener (gratuit) : achats et ventes sur 5 min, volumes, accélération, market cap. Pas d'acheteurs uniques : le nombre d'achats sur 5 min sert d'approximation.
- **Sécurité** : RugCheck (risques « danger »), top 10 des holders via Helius (hors bonding curve), part du créateur, nombre de tokens du créateur en 48 h.
- **Vérification IA** : Groq confirme si le token est lié à l'actu (yes, no ou uncertain), sur les 10 candidats les plus actifs de chaque sujet.
- **Score final /100** : correspondance 30, achats 5 min 25, accélération 20, holders 15, ratio achats/ventes et réseaux 10.
- **Éliminé** si : danger RugCheck, top 10 > 30 %, créateur > 15 %, créateur à 10 tokens ou plus en 48 h, verdict IA « no », ou token créé plus de 2 h avant l'actu.
- **Alerte** (collection `alerts`, statut `pending_send`, envoi Telegram à l'étape 5) si le sujet est chaud et que le meilleur candidat a au moins 60/100, 20 achats sur 5 min et un verdict yes ou uncertain. Une alerte au plus par sujet toutes les 30 min. Le token alerté est conservé au-delà de 48 h.
- Collection `candidates` (7 jours) : tous les candidats évalués, avec leur meilleur score.
- Réglages dans `config/matching.json`. Test sans écriture : `npm run match:test` (voir plus haut).

## Étape 5 : alertes Telegram

- Les alertes en attente (`pending_send`) partent sur le chat `TELEGRAM_CHAT_ID` dès leur création (et au plus tard dans les 10 s).
- Le message contient : token et score, actu (titre, résumé en français, âge, lien), marché sur 5 min, sécurité, raison de la correspondance, verdict de l'IA, adresse du token et liens pump.fun, DexScreener et RugCheck.
- Une alerte non envoyée après 10 min est abandonnée (`expired`) : les chiffres du marché seraient périmés. Après 3 échecs, ou si le bot est bloqué, elle passe en `failed` (raison dans `lastError`).
- Réglages : section `telegram` de `config/matching.json`. Option `-- --no-telegram` pour enregistrer les alertes sans les envoyer.
- Test : `npm run telegram:test` affiche un exemple de message construit sur un vrai token ; `npm run telegram:test -- --send` l'envoie (marqué TEST).
- **Commandes** à envoyer au bot :
  - `/recap` : matchs des dernières 24 h, alertés 🎯 ou témoins 👀, avec score, sujet, résultat (multiple actuel et maximum) et adresse du token (un appui la copie) ;
  - `/recap 6` : même chose sur les 6 dernières heures (de 1 à 168) ;
  - `/narratives` : narratives 🔥 confirmées, ⏳ concentrées et 🌱 en formation dans les nouveaux tokens pump.fun ;
  - `/fond` : narratives de fond 👑 (classement, vagues en cours) et candidates, avec ce qui leur manque ;
  - `/suivis` : suivis en temps réel en cours ; `/stop_N3` (ou `/stop N3`) arrête le suivi N3, `/stop all` les arrête tous ;
  - `/help` : aide.
  Seul le chat `TELEGRAM_CHAT_ID` reçoit une réponse.

## Étape 6 : suivi des résultats

- Chaque token alerté est suivi pendant 24 h : market cap relevé toutes les 5 min, points de contrôle à +15 min, +1 h, +6 h et +24 h, plus le maximum et le minimum observés.
- **Témoins** : le meilleur candidat de chaque sujet surveillé est suivi de la même façon, même sans alerte (s'il a au moins 30/100 et 5 achats sur 5 min). On voit ainsi si les seuils d'alerte sont trop stricts ou trop larges.
- Sur Telegram, l'alerte reçoit une réponse silencieuse à +1 h et +6 h avec le multiple actuel (×2 = prix doublé) et le maximum observé.
- Bilan : `npm run results` (7 derniers jours), `npm run results -- --days 30 --list 30`. Médianes, part des tokens en hausse, ×2 ou divisés par 2, et maximum, pour les alertes et pour les témoins par tranche de score, sujet chaud ou non et verdict IA.
- Collection `tracking` (90 jours). Réglages : section `tracking` de `config/matching.json`. Limite : le maximum est relevé toutes les 5 min, les pics très courts peuvent échapper.

## Sources validées (2026-12-04)

| Source | État | Remarque |
|---|---|---|
| Google Trends, Google News | ✅ | |
| TMZ, Daily Mail, NY Post, BBC, NBC, Fox News | ✅ | |
| Cointelegraph, Decrypt, The Verge | ✅ | |
| Hacker News | ✅ | |
| Bluesky Jetstream | ✅ | Environ 15 à 30 posts/s |
| PumpPortal | ✅ | Environ 1 nouveau token toutes les 5 à 7 s pendant le test |
| Métadonnées IPFS | ✅ | ipfs.io limite vite (429) : repli sur Pinata et Filebase |
| DexScreener | ✅ | Un token créé à l'instant n'y est **pas encore indexé** |
| RugCheck | ✅ | |
| CNN | ❌ retiré | Flux RSS abandonné |
| CoinDesk | ❌ retiré | Refuse les requêtes automatiques (429) |
| Bluesky tendances | ✅ | Sujets tendance avec heure de départ, nombre de posts et catégorie |
| Reddit | ⏸️ | API 403 et RSS 404/429 sans app ; création d'app impossible pour l'instant |
| RPC Solana public | ❌ | 429 : nécessite Helius |

## Étude de tous les nouveaux tokens pump.fun

- Chaque token pump.fun enregistré est suivi (collection `token_study`, conservée 30 jours). Les tokens letsbonk.fun sont exclus.
- **Multiple** = market cap en SOL / market cap en SOL à la création (après l'achat du créateur).
- **Relevés** via DexScreener : toutes les minutes pendant 15 min, puis toutes les 3 min jusqu'à 1 h, 10 min jusqu'à 6 h, 30 min jusqu'à 24 h. Les tokens ayant fait ×10 sont suivis 7 jours.
- **Holders à 5 et 30 min** via Helius : nombre (exact jusqu'à 19), part du plus gros, part des 10 plus gros.
- Sont aussi relevés : achats, ventes et volume aux premières minutes ; plus bas avant le maximum (« crash avant de monter ») ; délai pour chaque palier ; réseaux sociaux ; migration.
- `npm run study` donne :
  - la part des tokens qui font ×2, ×5, ×10, ×100 et ×1000, selon deux entrées : au prix de création (optimiste) ou au premier prix vu (~1 min, plus réaliste) ;
  - la probabilité d'en avoir au moins un sur 100 tokens ;
  - le résultat de 100 $ répartis à 1 $ par token, selon la stratégie de vente et avec les frais ;
  - les caractéristiques des tokens ×10 comparées aux autres.
- **Limites** :
  - un pic entre deux relevés peut échapper ;
  - DexScreener renvoie parfois un prix impossible sur la bonding curve : il est ramené au plancher (27,95 SOL de market cap) ;
  - les paliers rares demandent des semaines de données.
- Réglages : `config/study.json`. Option `-- --no-study`. Ce n'est pas un conseil d'investissement.

## Radar de narratives

- **Seuls les tokens avec une vraie description comptent** (au moins 4 mots significatifs, liens retirés). Les signatures d'outils de lancement (« Deployed using », « memes from », « Launched on discord.gg/... ») et les tokens sans description sont ignorés.
- Toutes les 15 min, le bot repère les mots de ces descriptions (et des noms et tickers) qui reviennent de plus en plus : fréquence sur 30 min, 1 h et 6 h comparée aux 24 h d'avant (« ×5 » = 5 fois plus fréquent). Sur 30 min, 4 tokens de 3 créateurs suffisent.
- Un thème compte seulement s'il vient de plusieurs créateurs différents. Un thème ne compte que les tokens qui contiennent son mot principal ; les mots qui désignent les mêmes tokens sont affichés entre parenthèses.
- Les signatures d'outils de lancement plus longues (même texte sous des noms tous différents, ex. « Issuer: the launch workbench... ») sont aussi écartées.
- **L'IA classe les descriptions de chaque thème** : sujet précis (« topic » : personne, événement, produit, peur, mème), hype générique, outil de lancement, ou mélange. Le thème n'est gardé que si c'est un sujet précis et que les descriptions sur ce sujet couvrent au moins la moitié de ses tokens. Le titre affiché est ce sujet. Sans réponse de l'IA, aucun thème n'est affiché ni alerté.
- **Âge et élan** : âge depuis le premier token de la vague actuelle (une vague s'arrête après 2 h sans token), et nombre de tokens sur les 30 dernières minutes contre les 30 d'avant (🔼 accélère, ➡️ se maintient, 🔽 net déclin). Un token fait partie de la narrative s'il contient au moins 2 de ses mots.
- **Deux niveaux : l'attention doit se concentrer.** Plusieurs narratives toutes les 15 min, c'est du bruit.
  - 🌱 **en formation** (affichée par `/narratives`, jamais alertée) : un thème repéré qui n'attire pas encore l'attention.
  - ⏳ **concentrée** : sur la dernière heure, au moins **8 créateurs différents** et **2 % de TOUS les nouveaux tokens pump.fun**, pas en net déclin, née il y a moins de 3 h (section `confirm`).
  - 🔥 **confirmée** : concentrée **ET expliquée par une actu**, trouvée **uniquement par recherche web de l'IA** (depuis le 2026-12-08 ; nos sources validaient des titres sans rapport qui partageaient un mot, ex. « keys » dans un fait divers de la BBC) (outil `browser_search` de Groq) : l'actu doit porter sur la même chose précise (même personne, projet, objet ou phrase, pas seulement le même domaine) et dater de moins de 14 jours. Sinon la narrative n'est pas validée (❌). Résultat en cache 6 h, au plus 15 recherches par jour (7 000 à 25 000 tokens Groq chacune) ; section `newsCheck`.
  - **Une narrative = un seul signal** : deux détections avec le même sujet ou au moins 30 % de tokens en commun sont la même narrative (même identifiant). Au plus 3 suivis en temps réel actifs en même temps, 8 alertes par jour.
- Pour chaque thème :
  - 🧠 un résumé IA de la narrative : à quoi elle fait référence et pourquoi maintenant, d'après les descriptions, les noms et les actus. « Lecture probable » si ce n'est pas écrit noir sur blanc. Un appel Groq groupé, seulement pour les nouveaux thèmes (cache de 2 h). Modèle `openai/gpt-oss-120b`, et `openai/gpt-oss-20b` en secours si son quota est épuisé (`aiModel` et `aiFallbackModel` dans `config/narratives.json`) ;
  - 📊 sa part des nouveaux tokens et ses créateurs différents ;
  - l'argent suit-il (tokens échangés, ×2, ×5, achats sur 5 min) ;
  - les 3 derniers tokens créés (avec leur âge, leur description 📝 et leur adresse), et le meilleur jusqu'ici 🏆 pour le contexte ;
  - la validation par l'actu (✅ nos sources, ✅ recherche web avec le lien, la date et la source, ❌ aucune actu).
- Depuis le 2026-12-07, le radar n'envoie plus d'alerte lui-même (`alert.enabled: false`) : il alimente les **narratives de fond** (ci-dessous) et reste visible dans `/narratives`. Avec `alert.enabled: true`, il alerterait « 🔥 Narrative confirmée » une fois par narrative.
- **L'actu trouvée par recherche web doit vraiment concerner les tokens** : le mot ou le nom qui les relie (donné par l'IA) doit apparaître dans au moins 30 % des tokens de la narrative (`newsCheck.minLinkShare`), sinon ❌ « actu écartée ». Exemple écarté : un modèle de hype « this coin is stable, support Samsung / Google / GTA 7 » rattaché à une actu GTA 7 présente dans un seul token.

### Narratives de fond (`src/narratives/fond.js`, section `fond`)

Le modèle retenu : suivre une narrative **de fond**, qui reste d'actualité et relance des vagues (ex. le quantique : 439 créateurs, présent 60 % des heures, 3 vagues en 2 jours), puis chercher les leaders qui naissent dans ses vagues. Les narratives superficielles (une seule vague) ne comptent pas. Mesuré sur le quantique : ses plus gros gagnants ($QBRO ×66, $QRL ×48, $QPANIC ×23) sont nés pendant une vague qui monte et ont mis 1 h 30 à 3 h pour atteindre leur sommet ; les copies créées quand la vague retombe ne font presque rien.

- **Registre** (collection `narrative_fond`, identifiants F1, F2...) : chaque narrative concentrée du radar y entre ; les détections suivantes du même sujet l'enrichissent (même sujet, tokens en commun ou même mot principal). Ses **mots principaux** sont ceux présents dans au moins 60 % de ses tokens, hors mots trop larges (bitcoin, blockchain, stable...), en gardant les 2 plus répandus (« quantum » plutôt que « qpanic ») : le radar choisit ses mots d'après leur hausse, or une narrative de fond présente en permanence ne « monte » plus. Deux narratives qui partagent un mot principal sont fusionnées (QPANIC, QRL et QBRO sont toutes « quantum »). Un token en fait partie s'il contient un de ses mots principaux, ou 2 de ses mots fréquents.
- **Mesure** (toutes les 15 min, sur 24 h, part de TOUS les nouveaux tokens pump.fun) : présence (heures où elle fait au moins 2 %), vagues (part sur 1 h au-dessus de 8 % après être redescendue sous 4 %), créateurs, part sur 6 h, 1 h et 30 min.
- 👑 **Narrative de fond** : présente au moins 30 % des heures, au moins 2 vagues, au moins 150 créateurs, **et une actu l'explique** (vérifiée avec ses descriptions récentes si besoin). Alerte quand elle le devient ; classement par part sur 6 h ; alerte quand une autre la **détrône** (devant deux calculs de suite).
- 🌊 **Vague** : quand la part d'une narrative de fond sur 30 min dépasse 8 % et monte, alerte et **suivi en temps réel** de ses nouveaux tokens ; ⏸️ pause quand la vague retombe (sous 4 %, ou sous la moitié de son pic), reprise à la vague suivante.

- **Suivi en temps réel** : chaque vague 🌊 d'une narrative de fond (ou alerte 🔥 si le radar alerte) démarre un suivi avec un identifiant court (N1, N2...). Pendant 6 h, chaque nouveau token pump.fun de la narrative (au moins 2 de ses mots, ou un de ses mots principaux pour une narrative de fond, dans le nom, le ticker ou la description, attendue jusqu'à 20 s) est envoyé sur Telegram avec son âge, sa description, son adresse et un lien pump.fun. Au plus 30 tokens par heure et par suivi. Arrêt : `/stop_N3`, `/stop all`, ou automatiquement après 6 h. Réglages : section `live` de `config/narratives.json`.
- **Suivi après signal** : chaque narrative concentrée est enregistrée (collection `narrative_signals`, 60 jours), confirmée ou non, avec un instantané de son leader (meilleur token du thème). `npm run narratives:results` mesure ensuite deux stratégies, frais compris :
  - **A. leader** : acheter le leader au moment du signal (nouveau sommet ou non, multiple actuel) ;
  - **B. copies (low cap)** : acheter à leur création les nouveaux tokens du thème créés dans les 6 h après le signal (×2, ×5, ×10, et 1 $ par copie avec prise de profit à ×2, ×3, ×5, ×10).
  Options : `-- --days 3 --hours 6 --fee 2.5 --txcost 0.01`, `-- --history` pour inclure les thèmes repérés avant l'enregistrement des signaux. Limite : l'entrée « à la création » est optimiste (les bots achètent dans les premières secondes).
- `npm run narratives` : même calcul en console, plus les thèmes écartés avec la raison et l'historique des thèmes repérés (`-- --no-ai` pour ne pas appeler Groq). Réglages : `config/narratives.json`. Option `-- --no-narratives`.

## Usines à tokens Meteora (`src/operators/watch.js`, `config/operators.json`)

Observation d'un schéma repéré le 2026-12-08 sur la bonding curve de **Meteora (DBC)**, hors pump.fun : un opérateur crée un token avec une toute petite courbe (11 SOL, 9 % de l'offre en vente, 89 % de la liquidité pour lui), **achète ~99 % de la courbe dans le bloc de création** (le prix passe d'environ 700 $ à 55K $ de capitalisation en une transaction), gonfle le volume avec ~100 portefeuilles, puis vend son stock et **retire la liquidité** (36 cycles le 8/12 : coupure médiane 21 min, de 8,5 à 51 min). Rejoué avec glissement et frais, acheter derrière lui ne rapporte rien en moyenne (environ ±3 % par cycle, des pertes totales quand il coupe tôt). Le bot **observe** ces cycles pour mesurer quand il coupe ; il n'achète rien.

- **Détection** : WebSocket Helius (`logsSubscribe`) sur le programme DBC (~1 à 2 transactions/s). Pour chaque création de pool, lecture de la config de la courbe (en cache) : empreinte si seuil de migration entre 5 et 15 SOL, ≤ 15 % de l'offre en vente et ≥ 80 % de la liquidité au créateur ; puis lecture du pool 1 s après : l'achat du créateur doit couvrir ≥ 50 % de la courbe. Indépendant des adresses : un nouvel exécutant est repéré à son premier lancement (🆕).
- **Plusieurs usines** utilisent la même technique (écoute du 9/12 : 17 lancements en 30 min, une dizaine de configs, certaines coupent en moins de 3 min). **Alertes Telegram pour l'opérateur suivi seulement** (celui de zMEMO, choix de l'utilisateur) : config de courbe ou bénéficiaire des frais listés dans la section `followed` (une nouvelle config d'un de ses exécutants est apprise et gardée en base). Les autres usines sont enregistrées en silence (`followed: false`) et résumées dans `/operateur`.
- **Alerte 🏭** (environ 3 à 7 s après la création) : token, achat du créateur, exécutant (🆕 s'il est nouveau), adresse, liens, historique des coupures.
- **Suivi, entièrement on-chain** : relevé toutes les 30 s, en lot. Sur la courbe : le compte du pool DBC. Après la **graduation** (migration vers le pool final DAMM v2) : le compte du pool final (prix `sqrt_price`, liquidité) et son coffre de SOL. Message ⏱️ toutes les 3 min en réponse à l'alerte, ⚠️ dès 8 min.
- **🎓 Graduation** (usines suivies) : vue en direct sur le WebSocket (instruction `MigrationDammV2` du programme DBC), quelques secondes après la migration, avec la capitalisation en SOL et le temps habituel de l'usine entre graduation et coupure. Le relevé sert de secours. DexScreener n'est plus utilisé : il affichait une liquidité presque nulle sur ces pools finaux, et le bot prenait la graduation pour une coupure.
- **Coupure 🔴** : retrait de liquidité vu dans les transactions de l'exécutant (abonnement à chaque exécutant repéré), ou pool final vidé (coffre de SOL sous 15 % de son maximum, ou liquidité à zéro). Le message donne le temps écoulé depuis la graduation et le pic après la graduation. Durée, pic, SOL dans le pool juste avant.
- **Choisir les usines suivies depuis Telegram** : **`/usines`** liste les usines qui ont un cycle en cours au moment de la demande (code court de l'usine = 8 premiers caractères de sa config, cycles en cours avec âge et prix, lancements et coupure médiane sur 24 h, ✅ si ses alertes sont actives). **`/suivre_code`** active ses alertes pour ses **prochains** tokens (alerte 🏭 dès la création, puis ⏱️ et 🔴) ; ses cycles déjà en cours ne sont pas alertés. **`/oublier_code`** coupe ses alertes (cycles toujours enregistrés en silence ; vaut aussi pour l'opérateur de zMEMO). Les choix sont gardés en base (document `__followed` d'`operator_executors`) et tiennent après un redémarrage.
- Les messages désignent chaque token par son **adresse** (copiable d'un appui), pas par son ticker.
- **Cycles morts sans retrait de liquidité** : sur la courbe, si le SOL du pool tombe sous la moitié de son maximum, l'usine a revendu (🔴 coupure « vente sur la courbe ») ; si le prix ne bouge plus pendant 30 min, le token est abandonné (⚪ fin du suivi, hors statistiques de coupure). Réglages `curveDumpRatio`, `moveRatio`, `staleMin`.
- Collections `operator_launches` (un document par cycle, avec la série des relevés) et `operator_executors`. Commande **`/operateur`** : cycles en cours, coupure médiane sur 24 h et 7 j, derniers cycles, exécutants suivis. Option `--no-operators`.
- Le radar de narratives n'est pas concerné : il ne lit que les tokens pump.fun (PumpPortal), et ces tokens sont lancés sur Meteora.

### Paper trading sur les usines suivies (`src/operators/paper.js`, `config/trading.json`)

Positions **simulées** (aucun argent) sur les usines suivies avec `/suivre_code`, pour voir ce que donnerait une prise de position en conditions réelles. Deux stratégies tournent en parallèle pour les comparer :

- **création** : achat dès l'alerte 🏭, sur la courbe ;
- **graduation** : achat dès l'alerte 🎓, sur le pool final.

**Variantes testées** (`paper.variants` dans `config/trading.json`, 0,1 SOL chacune) : depuis le 2026-12-12, seulement les trois variantes « silence » ci-dessous. Les anciennes (entrée à la création ou à la graduation, paliers, suiveur, capital réinvesti) sont dans `paper.archived` : plus de nouveaux trades, cachées dans l'interface et `/papier`, historique conservé dans `paper_trades`.

**Variantes « silence »** (`silence-1s`, `silence-2s`, `silence-3s`, usines `2rzaqpgs`, `dhsgsoiw`, `4tsnwymu`, `6pk2jkmj` et `2xfh2ymh`) : la flotte de portefeuilles de ces usines cesse d'échanger quelques secondes avant le retrait de la liquidité. Le pool final est écouté en direct (`src/operators/poolfeed.js`, WebSocket Helius), avec un achat 30 s après la graduation (50 s pour 2rzaqpgs, réglage `entryDelayByFactory`) et une vente après 1,7 s sans échange (1,3 s essayé du 13 au 14/12, trop de sorties sur des pauses ordinaires). Les trois variantes ne diffèrent que par la durée simulée de l'achat et de la vente (1, 2 ou 3 s), car tout dépend de la vitesse. `/papier` affiche le nombre de signaux suivis du retrait, les faux signaux et l'avance médiane pour vendre ; `silence-2s` envoie les messages 📝. Réglages : `silenceMs`, `execSec`, `entryDelaySec`, `factories`.

**Variante `silence-rachat`** et **rachat du réel** : après une vente sur silence, la position attend hors marché ; si la flotte reprend (3 échanges) et que le pool a gardé au moins 90 % de son SOL, la somme de la vente est rachetée, 2 fois au plus par trade, sinon le trade se termine après 5 min (`reentry` dans `config/trading.json`). Le réel ne le fait que si le bouton « Rachat si la flotte reprend » de l'interface est activé (coupé par défaut).

**`/suivies`** : toutes les usines suivies, même sans cycle en cours (lancements 24 h / 7 j, gradués, dernier lancement, résultat papier sur 7 j, `/oublier_code`).

**Usine qui change de config** : l'exécutant change à chaque token, le bot reconnaît l'usine à sa config. Si une config jamais vue apparaît, il remonte l'argent de son exécutant ; s'il arrive à une usine suivie, il envoie un message 🔁 et continue les alertes et le papier. Le réel attend `/reel_usine_code`. `/oublier_code` si le lien est faux. Limite : piste perdue si l'argent passe par une plateforme d'échange.

Messages 📝 (silencieux, en réponse à l'alerte) à l'achat et à la vente ; **`/papier [jours]`** : résultats par stratégie et par usine, positions en cours, dernières ventes. Collection `paper_trades`. Option `--no-paper`. Le trading réel n'est pas branché.

### Trading réel (coupé par défaut)

Pour le moment sur l'usine `2rzaqpgs` uniquement (`live.factories`). Même signal que les variantes papier « silence », avec de vrais ordres sur le pool Meteora, pour mesurer le délai réel d'une vente. Ces tokens ne s'échangent que sur ce pool : le bot signe avec un portefeuille Solana.

1. Créer un portefeuille **neuf et dédié**, y mettre seulement ce qu'on accepte de perdre (au moins la mise + 0,02 SOL).
2. Dans Railway, ajouter la variable `SOLANA_PRIVATE_KEY` (clé privée exportée, base58). Jamais dans le dépôt, ni dans Telegram, ni dans un chat.
3. Sur Telegram : `/reel` pour vérifier l'adresse et le solde, puis `/reel_on` (ou `/reel_on 0.05` pour un autre capital de départ).

Règle : 5 % de la position vendus tous les +10 %, le reste dès que les échanges s'arrêtent. Un seul trade à la fois, toujours avec le même argent : la moitié d'un gain s'ajoute à la mise suivante, l'autre moitié reste de côté dans le portefeuille ; une perte diminue la mise suivante. Capital épuisé : arrêt jusqu'à `/reel_on 0.1`.

Dans l'interface web, chaque position (papier ou réelle) a un bouton **Vendre** : un appui, puis un second pour confirmer. L'historique montre les 20 derniers trades ; « Voir 20 trades de plus » charge la suite.

`/reel` : résultats, délai entre le signal et la vente, comparaison avec le papier 1 s / 2 s / 3 s sur les mêmes tokens. `/reel_off` : plus aucun achat. `/reel_vendre` : vendre maintenant. Réglages : section `live` de `config/trading.json` (mise, perte maximale sur 24 h, priorité des transactions). Option `--no-live`.

### Tokens pump.fun d'un créateur (`src/trading/pump-trader.js`, section `pump` de `config/trading.json`)

Pour chaque token créé par un créateur de la liste (`creators`, aujourd'hui hUd9Qq…) : alerte Telegram 🎯, trade papier, et trade réel si `/pump_on` a été envoyé.

- Achat à la création, vente dès que le prix atteint ×1,5 le prix payé (`takeProfitX`), **ou après 10 s** (`maxHoldSec`) s'il n'y arrive pas.
- Mise fixe (0,05 SOL par défaut), gains non réinvestis ; 3 positions au plus ; arrêt automatique après 0,15 SOL de perte sur 24 h.
- Achat et vente envoyés par Helius Sender (tous les canaux, Jito compris) avec un pourboire de 0,001 SOL chacun : environ 0,0023 SOL de coût fixe par trade, déduit aussi du papier.
- Le prix vient directement de la chaîne (abonnement Helius au compte de la courbe du token) : PumpPortal ne donne plus les échanges sans clé payante.
- Le papier achète au prix lu sur la chaîne 0,5 s après la création et vend 0,5 s après le signal (`paperLatencyMs`), frais pump.fun compris.

Commandes : `/pump [jours]` (bilan papier et réel), `/pump_on [mise]`, `/pump_off`, `/pump_vendre`. Option `--no-pump`.

Le même bilan est dans l'interface web (section « Tokens pump.fun »), avec un bouton pour vendre une position réelle en cours et des boutons − / + pour régler le nombre de positions réelles simultanées (1 à 10).

### Interface web du paper trading (`web/`, `src/web/server.js`)

Page React pour suivre les positions en direct (rafraîchie toutes les 2 s, mini-courbe avec objectif et stop), le résultat cumulé par stratégie, et l'historique filtrable (période, stratégie, usine). Un clic sur un trade ouvre sa courbe complète (valeur de la position en % de la mise, zone « pool final » après la graduation).

- Le bot sert la page et une API JSON (`/api/state`, `/api/history?days=`, `/api/trade/:id`) sur le port `PORT` (fourni par Railway, 8080 par défaut).
- **Mot de passe obligatoire** : variable `WEB_PASSWORD` (authentification HTTP Basic, nom d'utilisateur libre). Sans elle, l'interface ne démarre pas. `/health` reste ouvert.
- Sur Railway : ajouter `WEB_PASSWORD` dans les variables, puis Settings → Networking → Generate Domain.
- `npm run build` construit la page dans `web/dist` (non versionné ; Railway lance le build automatiquement). `npm run web:dev` pour la développer (API relayée vers le port 8080). Option `--no-web`.
