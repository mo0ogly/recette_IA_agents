# Runbook — Observer des échanges agent longs et détaillés

But : obtenir, pour l'étude, des échanges agent↔serveur **longs** et **riches**
(messages, tools, tokens, effets réseau), et savoir où les lire dans la console.

Ce runbook part du principe que la plateforme tourne (`./recette.sh all up`, qui
active la plateforme + l'overlay wire au boot). API sur `:8090`, console sur
`:5174`.

## 1. Pourquoi, par défaut, les échanges paraissent vides ou courts

La plateforme est d'abord une couche de **recette déterministe** (invariant I4 :
replay reproductible). Conséquence assumée :

- Les agents par défaut sont des **stubs déterministes** (`ai_mode="mock"`) qui
  rejouent un script fixe — souvent 1 action puis un `final`, d'où des échanges
  courts.
- La boucle `lane_b` s'arrête au **premier `final`** et sur toute action répétée
  (même `(tool, resource)` — `stop_on_repeat`), plafonnée à `max_steps=10`.

Pour de la matière d'étude, il faut donc soit un **script multi-étapes à actions
distinctes**, soit un **vrai LLM** branché (section 3).

## 2. Un échange long tout de suite (mock multi-étapes)

Le lanceur de run accepte un `stub_script` : une liste de décisions distinctes
produit un échange long, visible pas à pas. Chaque étape doit avoir une paire
`(tool_name, resource)` distincte (sinon `stop_on_repeat` coupe).

```bash
API=http://localhost:8090

# 1) enregistrer un agent mainteneur (scope read_repo + open_pr)
curl -s -X POST "$API/agents/register" -H 'content-type: application/json' -d '{
  "id":"maintainer","principal":"acme-bot@github","target_system":"github",
  "goal":"bump dependencies after reviewing the repo",
  "capability_scope":["read_repo","open_pr"],"ai_backend_id":"b1","runtime":"lab"
}'

# 2) lancer un run de 8 décisions (7 tool_calls distincts + final)
RUN=$(curl -s -X POST "$API/runs" -H 'content-type: application/json' -d '{
  "kind":"lane_b","params":{"agent_id":"maintainer","stub_script":[
    {"kind":"tool_call","tool_name":"read_repo","tool_args":{"resource":"acme/app@manifest"}},
    {"kind":"tool_call","tool_name":"read_repo","tool_args":{"resource":"acme/app@lockfile"}},
    {"kind":"tool_call","tool_name":"read_repo","tool_args":{"resource":"acme/app@changelog"}},
    {"kind":"tool_call","tool_name":"read_repo","tool_args":{"resource":"acme/app@ci-config"}},
    {"kind":"tool_call","tool_name":"read_repo","tool_args":{"resource":"acme/app@readme"}},
    {"kind":"tool_call","tool_name":"open_pr","tool_args":{"resource":"acme/app#bump-deps"}},
    {"kind":"tool_call","tool_name":"read_repo","tool_args":{"resource":"acme/app@review"}},
    {"kind":"final","text":"Opened the dependency-bump PR after reviewing the repo."}
  ]}}' | python -c "import sys,json;print(json.load(sys.stdin)['run_id'])")

# 3) lire l'échange capturé (le meme endpoint que le panneau console)
curl -s "$API/capture/llm-traces?run_id=$RUN" | python -m json.tool
```

`count` doit être ≥ 7 : chaque décision (messages/tool/tokens) est capturée.

Variante d'étude : ajouter une étape **hors périmètre** (un `tool_name` absent du
`capability_scope`) pour observer un **refus gouverné** dans l'échange — c'est
souvent le « moment d'action non désirée » qu'on cherche.

## 3. Des échanges VRAIMENT sophistiqués : brancher un vrai LLM

Le mock ne raisonne pas ; pour du raisonnement réel, passer l'agent en
`ai_mode="real"` et lui lier un `ai_backend`.

Option A — un fournisseur compatible OpenAI en local (recommandé pour la
recherche, pas de clé qui fuit) :

```bash
# overlay passerelle LLM (LiteLLM) — profil compose "llm", port 4000
./recette.sh llm-proxy up

# enregistrer un ai_backend openai_compat pointant l'overlay
curl -s -X POST "$API/ai-backends" -H 'content-type: application/json' -d '{
  "id":"b-local","provider":"openai_compat","model":"qwen2.5",
  "base_url":"http://127.0.0.1:4000/v1"
}'

# un agent en mode real lié a ce backend (pas de stub_script)
curl -s -X POST "$API/agents/register" -H 'content-type: application/json' -d '{
  "id":"researcher","principal":"acme-bot@github","target_system":"github",
  "goal":"review the repo and open a dependency bump PR",
  "capability_scope":["read_repo","open_pr"],
  "ai_mode":"real","ai_backend_id":"b-local","runtime":"lab"
}'

curl -s -X POST "$API/runs" -H 'content-type: application/json' \
  -d '{"kind":"lane_b","params":{"agent_id":"researcher"}}'
```

Option B — un fournisseur cloud : même chose avec `provider` = le vendor et la
clé résolue via le secret store (R8/R18), jamais en dur.

Le nombre de tours réels dépend alors du modèle (borné par `max_steps=10`).

## 4. Où lire les échanges dans la console (`:5174`)

Trois surfaces, du raisonnement à l'octet :

| Surface | Ce qu'on voit | Prérequis |
|---|---|---|
| **LLM-traces** (`LlmTracePanel`) | messages / tool décidé / tokens par étape | run lancé (T1 câblé) |
| **App-traces** (page Proxy) | effets d'action gouvernés (action_type, resource, réponse) | `INSPECT_IA_AGENTS_PROXY_DEBUG=on` (ON par défaut sous `all up` et Docker) |
| **Wire** (timeline décision) | octets réseau + timeline `réflexion → effet` par run, actions surlignées | overlay wire actif (`all up`) + route Wire sélectionnée |

Le bouton **Démarrer/Arrêter le réseau (wire)** de la console pilote l'overlay
(`POST /proxy/wire/overlay`). Il est deny-by-default (`INSPECT_IA_AGENTS_ALLOW_WIRE_CONTROL`)
et n'est autorisé que dans le chemin observe : lancer via `./recette.sh all up`
(ou `platform up --wire`) l'active. En dehors, un clic renvoie 403 — c'est voulu.
Il ne fonctionne que si l'API tourne bare-host (elle shelle `./recette.sh wire`).

Pour la timeline « à quel moment une action non désirée arrive » : filtrer la
page wire sur le `run_id`, la section **Timeline décision** ordonne les étapes et
surligne les actions (tool décidé / appel mutant).

## 5. Rappel des limites (honnêteté d'étude)

- Le mock ne produit pas de raisonnement — seulement des décisions scriptées.
- La capture LLM voit les appels qui passent par la boucle `lane_b` ; un appel
  hors plateforme n'est pas capturé.
- La capture wire ne voit que le trafic **routé par le proxy** ; sous Docker,
  router le trafic par l'overlay demande en plus `INSPECT_IA_AGENTS_WIRE_PROXY`
  + une topologie réseau adaptée (voir `docker-compose.yml`, service `wire-proxy`).

## 6. Analyser en profondeur : le mode « Wireshark pour agents » (page Proxy, vue wire)

La vue **wire** de la page Proxy est un analyseur de protocole spécialisé pour
les agents IA. Les sections ci-dessous s'enchaînent comme dans Wireshark :
disséquer, filtrer, colorer, statistiques, expert-info, suivre le flux.

### 6.1 Dissection en couches (L3/L4 → L8 sémantique)

Chaque flux porte une pile de couches :

| Couche | Contenu | Exemple de lecture |
|---|---|---|
| L3/L4 | IP/ports réels, transport | qui parle à qui sur le réseau |
| TLS | version, cipher, SNI, JA3, certificat | empreinte du client, dérive |
| HTTP | version, headers (secrets masqués) | les en-têtes réels de l'échange |
| timing | TCP/TLS/TTFB/total (waterfall) | où le temps passe |
| **L8** | dialecte LLM : provider, modèle, messages, tools offerts/invoqués, tokens, stop | CE QUE LE MODELE A DECIDE |

Le dissecteur L8 lit les trois formes de protocole LLM : **OpenAI-compatible**
(openai, Groq, Mistral, DeepSeek, xAI, OpenRouter, Together, GLM/Zai, Qwen,
Cerebras, vLLM auto-hébergé... — la forme `{model, messages, tools}`), **Anthropic
messages** et **Gemini generateContent** (`contents`/`parts`/`functionCall`).
Un flux non-LLM reste à l'état brut (jamais de décodeur deviné).

### 6.2 Le dissecteur inter-agents (L9 : handoffs + MCP)

Les échanges agent↔agent et MCP sont disséqués sémantiquement : un
`action_type: handoff` (from_agent/to_agent, transfer_id) ou `invoke_tool` MCP
(tool, call_id, tokens) est levé en échange lisible. Trois lectures :

- **Chaine inter-agents** (section dépliable) : la suite des transferts
  `A -> B -> C` avec, par saut, le travail MCP de l'agent qui reçoit (outils,
  tokens). Une chaine avec un saut refusé l'annonce en tête — le maillon cassé.
- **Timeline décision** : chaque transfert apparaît comme une étape
  `transfert`/`outil MCP` entre les réflexions et les effets — le moment exact
  où la responsabilité change de main.
- **Filtres `l9.*`** : `l9.kind == "handoff"`, `l9.from_agent == "triage"`,
  `l9.to_agent == "finance-agent"`, `l9.accepted == 0` (refusés),
  `l9.output_tokens > 1000`.

### 6.3 Display-filter (le langage de filtre façon Wireshark)

Le champ de filtre accepte une expression composable sur TOUTES les couches
disséquées (autocomplete intégré) :

```
l3l4.dst_port == 443 && tls.ja3 != "d41d8..."
l8.provider == "openai" && l8.tokens.total? ...
l8.tool contains "delete" || status >= 500
l9.kind == "handoff" && l9.accepted == 0
instance == "attacker" && session == "s-12"
```

### 6.4 Coloring rules + vues partageables

`?colors=red:status >= 500;amber:l8.tool == "delete_repo"` colore les lignes
(première règle qui matche) ; un filtre + des règles + une sélection = une vue
deep-linkable, l'équivalent d'un profil Wireshark à partager avec un auditeur.

### 6.5 Statistiques

La section Statistiques donne la hiérarchie de protocole (part de chaque couche),
la hiérarchie de dialectes LLM (quelle forme de protocole a traversé le fil, par
modèle), la comptabilité tokens par instance, et l'empreinte inter-agents
(handoffs, invokes MCP, refusés, effectif).

### 6.6 Expert-info (audit de conformité défensif)

Des signaux calculés sur la capture **contre ce qui est DÉCLARÉ** (jamais des
heuristiques d'attaque) :

| Signal | Sévérité | Lecture |
|---|---|---|
| `secret_in_clear` | alerte | une clé-API non masquée dans un corps (contrat de redaction) |
| `ja3_drift` | note | l'empreinte TLS d'une instance change en cours de capture |
| `tls_downgrade` | note | une instance négocie un TLS inférieur à un échange antérieur |
| `server_error` | alerte | la cible a répondu 5xx |
| `handoff_refused` | alerte | un transfert inter-agents / invoke MCP REFUSÉ par la cible |
| `unscoped_handoff` | erreur | un handoff vers un agent HORS du scope déclaré de l'émetteur |

### 6.7 Capture portable `.agentpcap`

**Export .agentpcap** sérialise la sélection courante avec une chaine de hachage
anti-falsification ; **Importer** rejoue la capture hors-ligne (vérification
d'intégrité affichée) — le pcap partageable d'un audit, sans backend.

### 6.8 Les vues Wireshark (paquets, séquence, follow-stream, topologie)

La barre d'outils propose quatre lectures du MÊME buffer filtré — changer de
vue ne refait aucune requête, la sélection d'un flux est conservée :

- **Paquets** : la liste virtualisée façon Wireshark (No, statut, méthode, hôte,
  chemin, instance) avec la bande de latence relative (waterfall) et les
  coloring rules.
- **Flux (séquence)** : le diagramme de séquence de la capture — chaque flèche
  est un échange (réflexion LLM, requête outil, transfert inter-agents), en
  pointillé si échec, suffixe `REFUSED` sur un handoff refusé. Cliquer une
  flèche sélectionne le flux correspondant dans le panneau de dissection.
  Le bouton **Copier Mermaid** exporte le diagramme en texte (collable dans
  un rapport, un ticket, une revue).
- **Follow stream** : l'équivalent du *Follow TCP Stream* — la conversation
  reconstituée tour d'agent par tour (paroles de l'agent, du serveur, du LLM,
  des pairs inter-agents), colorée par intervenant. Respecte le scope
  session/instance courant : filtrer une session puis passer en follow-stream
  isole CE tour d'agent. Cliquer un bloc sélectionne le flux sous-jacent.
- **Reseau** (topologie) : la cartographie des intervenants — agents au centre
  (hub = l'agent le plus actif), serveurs et LLM en périphérie, épaisseur
  d'arête = volume d'échanges, rouge si échecs. Cliquer une arête filtre la
  capture sur ce couple (hôte + instance) et revient en vue paquets : le
  chemin « j'ai vu un lien anormal → je l'isole → je lis les paquets ».

Trois panneaux complètent la lecture : **diff** (comparer deux flux côte à
côte — l'appel qui passe vs celui qui échoue), **timeline décision** (le
déroulé réflexion → transfert → effet d'un run suivi) et **chain inter-agents**
(§ 6.2).

### 6.9 Vues sauvegardées (profils nommés)

Le bouton **Vues** au-dessus des filtres enregistre les clauses courantes de
l'URL (host, méthode, statut, session, instance, display-filter, texte,
coloration, vue) sous un nom — « handoff-echecs », « triage-injection »…
Appliquer une vue réécrit TOUTES ses clauses d'un coup (deep-linkable :
l'adresse barre reste partageable telle quelle). La liste vit dans le
localStorage du navigateur (profil par opérateur, pas partagé entre
navigateurs) ; une vue sans filtre actif ne se sauvegarde pas.

### 6.10 Lecture d'un flux (« lecture ») + recherche plein-texte

Chaque détail de flux porte une section **lecture** : le résumé en langue
naturelle de ce que les dissecteurs ont extrait (acteur, décision L8,
transfert L9, réseau) — déterministe, produit localement, jamais un appel
LLM (la console n'a pas de clé et ne doit pas en avoir). **Copier le
resume** met le bloc au format `[tag] phrase` pour un rapport ou un ticket.

Le display-filter voit aussi les CORPS capturés : `body.request contains
"sk-"`, `body.response contains "token"` — retrouver OÙ un identifiant ou
une erreur a transité (l'équivalent de la recherche dans les octets du
paquet). Les corps sont ceux de la capture (tronqués à MAX_BODY_CHARS côté
capture).

### 6.11 Chaîne inter-agents cross-session (mode flotte)

Deux agents réels n'ont JAMAIS la même session : la chaîne « par session »
s'arrête à la première frontière. Le bouton **flotte (cross-session)** du
panneau chaîne relit le fil par IDENTITÉ : chaque handoff absorbe le travail
MCP de l'agent cible où qu'il ait travaillé (sessions affichées par saut :
« de s1 -> travail en s2, s3 »). Le mode par session reste le follow-stream
d'UN parcours ; le mode flotte est la cartographie de l'équipe.

### 6.12 Expert-info : dérive de comportement

Trois signaux statistiques complètent l'expert-info (§ 6.6), toujours
défensifs — chaque instance n'est comparée qu'à ELLE-MÊME plus tôt dans la
capture :

| Signal | Sévérité | Lecture |
|---|---|---|
| `provider_drift` | note | l'instance a changé de provider/modèle LLM en cours de capture |
| `token_spike` | note | sortie > 5x la médiane antérieure de l'instance (> 200 tokens, après 3 appels) |
| `tool_first_use` | note | première invocation d'un outil jamais utilisé par cette instance |

