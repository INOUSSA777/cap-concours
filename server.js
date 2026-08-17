const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
require("dotenv").config();
const OpenAI = require("openai");

const app = express();
app.use(cors());
app.use(express.json());

app.use("/files", express.static(path.join(__dirname, "files")));

app.get("/documents/:concours/:category", (req, res) => {
  const { concours, category } = req.params;
  const dir = path.join(__dirname, "files", concours, category);
  if (!fs.existsSync(dir)) return res.json({ documents: [] });
  const filenames = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".pdf"));
  const documents = filenames.map((filename) => ({
    title: filename.replace(/\.pdf$/i, "").replace(/[_-]/g, " "),
    url: `/files/${concours}/${category}/${encodeURIComponent(filename)}`,
  }));
  res.json({ documents });
});

app.get("/privacy", (req, res) => {
  res.sendFile(__dirname + "/privacy.html");
});

const groq = new OpenAI({
  apiKey: process.env.GROQ_API_key,
  baseURL: "https://api.groq.com/openai/v1",
});

const FIELD_LABELS = {
  presentation: "Présentation",
  conditions: "Conditions d'accès",
  programme: "Programme des épreuves",
  conseils: "Conseils de préparation",
};

const KNOWN_CONCOURS = {
  enaref: "ENAREF", enam: "ENAM", fonction_publique: "Fonction Publique",
  enep: "ENEP", ens: "ENS", sante: "Santé",
  police: "Police", gendarmerie: "Gendarmerie", eaux_et_forets: "Eaux et Forêts",
  bceao: "BCEAO", agriculture: "Agriculture",
  issea: "ISSEA", iford: "IFORD", douanes: "Douanes",
  concours_internationaux: "Concours Internationaux",
};

function fieldFilePath(concours, field) {
  const dir = path.join(__dirname, "data", concours);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${field}.json`);
}

async function tavilySearch(query) {
  const response = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.TAVILY_API_key}` },
    body: JSON.stringify({ query, max_results: 5, search_depth: "basic" }),
  });
  if (!response.ok) throw new Error(`Tavily a répondu ${response.status}`);
  return response.json();
}

async function generateField(concours, field) {
  const label = FIELD_LABELS[field];
  if (!label) throw new Error("Champ inconnu : " + field);
  const nomConcours = KNOWN_CONCOURS[concours] || concours.toUpperCase();

  const query = `${nomConcours} concours ${label} conditions programme épreuves Afrique`;
  const searchResult = await tavilySearch(query);
  const sources = (searchResult.results || [])
    .map((r, i) => `Source ${i + 1} (${r.url}) :\n${r.content}`)
    .join("\n\n");

  const systemPrompt =
    `Tu rédiges la section "${label}" de la fiche du concours ${nomConcours} pour l'application CAP CONCOURS. ` +
    `Base-toi UNIQUEMENT sur les sources fournies ci-dessous. Si les sources ne donnent pas assez d'information fiable, ` +
    `dis-le clairement plutôt que d'inventer. Réponds en français, en 150 mots maximum, sans préambule, directement le contenu de la section. ` +
    `Cite la source (nom du site) pour toute information précise (date, montant, condition).\n\nSOURCES:\n${sources}`;

  const completion = await groq.chat.completions.create({
    model: "openai/gpt-oss-120b",
    max_tokens: 500,
    messages: [{ role: "system", content: systemPrompt }, { role: "user", content: `Rédige la section ${label}.` }],
  });

  const content = completion.choices?.[0]?.message?.content || "";
  const payload = { content, updatedAt: new Date().toISOString(), sources: (searchResult.results || []).map((r) => r.url) };
  fs.writeFileSync(fieldFilePath(concours, field), JSON.stringify(payload, null, 2));
  return payload;
}

function setFieldManually(concours, field, contenu) {
  const label = FIELD_LABELS[field];
  if (!label) throw new Error("Champ inconnu : " + field);
  const payload = { content: contenu, updatedAt: new Date().toISOString(), sources: [] };
  fs.writeFileSync(fieldFilePath(concours, field), JSON.stringify(payload, null, 2));
  return payload;
}

app.get("/field/:concours/:field", (req, res) => {
  const { concours, field } = req.params;
  const file = fieldFilePath(concours, field);
  if (!fs.existsSync(file)) return res.json({ content: null, updatedAt: null });
  res.json(JSON.parse(fs.readFileSync(file, "utf8")));
});

app.post("/field/:concours/:field", async (req, res) => {
  try {
    const payload = await generateField(req.params.concours, req.params.field);
    res.json(payload);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Erreur serveur lors de la recherche/rédaction" });
  }
});

app.post("/api/chat", async (req, res) => {
  try {
    const { system, messages } = req.body;
    if (!Array.isArray(messages)) {
      return res.status(400).json({ error: "messages doit être un tableau" });
    }
    const response = await groq.chat.completions.create({
      model: "openai/gpt-oss-120b",
      max_tokens: 1000,
      messages: [{ role: "system", content: system || "" }, ...messages],
    });
    const reply = response.choices?.[0]?.message?.content || "";
    res.json({ reply });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

const ADMIN_TOOLS = [
  {
    type: "function",
    function: {
      name: "remplir_section",
      description:
        "Recherche les informations à jour sur le web et rédige/écrase une section précise (présentation, conditions, programme, ou conseils) pour un concours donné.",
      parameters: {
        type: "object",
        properties: {
          concours: { type: "string", description: "Slug du concours parmi : " + Object.keys(KNOWN_CONCOURS).join(", ") },
          section: { type: "string", enum: Object.keys(FIELD_LABELS) },
        },
        required: ["concours", "section"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "definir_contenu_section",
      description:
        "Enregistre un texte fourni directement par le développeur dans une section précise (présentation, conditions, programme, ou conseils) d'un concours donné, sans recherche web.",
      parameters: {
        type: "object",
        properties: {
          concours: { type: "string", description: "Slug du concours parmi : " + Object.keys(KNOWN_CONCOURS).join(", ") },
          section: { type: "string", enum: Object.keys(FIELD_LABELS) },
          contenu: { type: "string", description: "Le texte exact à enregistrer dans cette section." },
        },
        required: ["concours", "section", "contenu"],
      },
    },
  },
];

app.post("/admin/chat", async (req, res) => {
  if (req.headers["x-admin-secret"] !== process.env.ADMIN_SECRET) {
    return res.status(403).json({ error: "Accès refusé." });
  }
  try {
    const { messages } = req.body;
    if (!Array.isArray(messages)) return res.status(400).json({ error: "messages doit être un tableau" });

    const systemPrompt =
      `Tu es l'assistant administrateur de l'application CAP CONCOURS, réservé au développeur. Tu as deux outils : ` +
      `(1) remplir_section : recherche le web et rédige toi-même une section (présentation, conditions, programme, conseils) d'un concours. ` +
      `Utilise-le quand le développeur veut des informations à jour trouvées automatiquement. ` +
      `(2) definir_contenu_section : enregistre tel quel un texte que le développeur te fournit directement dans sa demande. ` +
      `Utilise-le quand le développeur te donne lui-même le contenu exact à mettre quelque part. ` +
      `Ce n'est pas une simulation : les deux outils écrasent réellement le contenu existant dans l'app. ` +
      `Concours connus (slug -> nom) : ${JSON.stringify(KNOWN_CONCOURS)}. ` +
      `Quand le développeur demande plusieurs actions, appelle les outils autant de fois que nécessaire. ` +
      `Une fois terminé, résume clairement ce qui a été fait.`;

    let convo = [{ role: "system", content: systemPrompt }, ...messages];
    const actionsLog = [];

    for (let step = 0; step < 8; step++) {
      const completion = await groq.chat.completions.create({
        model: "openai/gpt-oss-120b",
        max_tokens: 800,
        messages: convo,
        tools: ADMIN_TOOLS,
        tool_choice: "auto",
      });
      const msg = completion.choices[0].message;
      convo.push(msg);

      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        return res.json({ reply: msg.content || "", actions: actionsLog });
      }

      for (const call of msg.tool_calls) {
        const args = JSON.parse(call.function.arguments || "{}");
        let resultText;
        try {
          const result =
            call.function.name === "definir_contenu_section"
              ? setFieldManually(args.concours, args.section, args.contenu)
              : await generateField(args.concours, args.section);
          actionsLog.push({ concours: args.concours, section: args.section, status: "ok" });
          resultText = `Section "${args.section}" du concours "${args.concours}" mise à jour avec succès. Contenu : ${result.content}`;
        } catch (e) {
          actionsLog.push({ concours: args.concours, section: args.section, status: "erreur", error: e.message });
          resultText = `Erreur en modifiant "${args.section}" pour "${args.concours}" : ${e.message}`;
        }
        convo.push({ role: "tool", tool_call_id: call.id, content: resultText });
      }
    }
    res.json({ reply: "J'ai effectué plusieurs actions mais je m'arrête là pour cette requête (limite de sécurité atteinte).", actions: actionsLog });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Erreur serveur (assistant admin)" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Backend CAP CONCOURS (Groq + Tavily) sur le port ${PORT}`));